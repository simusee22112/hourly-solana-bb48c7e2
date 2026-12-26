"""Hourly Solana bars bot: breadth-scaled trend following with vol targeting.

Long only. A symbol earns weight only when its fast EMA is above its slow
EMA and 24h momentum is positive; weight is inverse to recent hourly
volatility, capped per symbol, and total exposure scales with how many
symbols are in an uptrend. Rebalances only on a meaningful weight gap so
fees (10bps) and slippage do not eat the edge. A drawdown brake halves
exposure well before the 25% guardrail.
"""
import math
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor"))
import makefun_bars

FAST, SLOW = 12, 48
HISTORY = 96
MAX_WEIGHT = 0.20          # under the 2500bps cap
REBALANCE_GAP = 0.03       # ignore weight drift smaller than 3% of equity
MIN_TRADE_FRAC = 0.01


class Bot:
    def __init__(self):
        self.closes = {}
        self.peak_equity = 0

    def _ema(self, xs, span):
        k = 2.0 / (span + 1)
        e = xs[0]
        for x in xs[1:]:
            e += k * (x - e)
        return e

    def _targets(self, state):
        scores = {}
        for sym in state.symbols:
            xs = self.closes.get(sym, [])
            if len(xs) < SLOW + 2:
                continue
            fast, slow = self._ema(xs[-SLOW - 24:], FAST), self._ema(xs[-SLOW - 24:], SLOW)
            mom24 = xs[-1] / xs[-25] - 1.0 if len(xs) >= 25 else 0.0
            mom72 = xs[-1] / xs[-73] - 1.0 if len(xs) >= 73 else mom24
            if fast <= slow or mom24 <= 0:
                continue
            rets = [math.log(xs[i] / xs[i - 1]) for i in range(max(1, len(xs) - 48), len(xs))]
            vol = math.sqrt(sum(r * r for r in rets) / max(1, len(rets))) or 0.01
            strength = min(2.0, max(0.2, (mom24 + 0.5 * mom72) * 20.0))
            scores[sym] = strength / max(vol, 0.004)
        if not scores:
            return {}
        breadth = len(scores) / max(1, len(state.symbols))
        exposure = 0.35 + 0.60 * breadth          # 35%..95% invested
        total = sum(scores.values())
        return {s: min(MAX_WEIGHT, exposure * v / total) for s, v in scores.items()}

    def on_batch(self, state, batch):
        for bar in batch.get("bars", []):
            sym, c = bar.get("symbol"), bar.get("c")
            if sym and c is not None:
                xs = self.closes.setdefault(sym, [])
                xs.append(float(c))
                del xs[:-HISTORY]
        if state.warming_up or state.equity <= 0:
            return []
        self.peak_equity = max(self.peak_equity, state.equity)
        targets = self._targets(state)
        if self.peak_equity and state.equity < 0.88 * self.peak_equity:
            targets = {s: w * 0.5 for s, w in targets.items()}   # drawdown brake

        orders = []
        # Sells first: trim/exit anything above target by more than the gap.
        for sym, pos in sorted(state.positions.items()):
            value = state.value(sym, pos.qty)
            weight = value / state.equity
            want = targets.get(sym, 0.0)
            if weight - want > REBALANCE_GAP and value > 0:
                frac = min(1.0, (weight - want) / weight) if weight else 1.0
                qty = int(pos.qty * frac)
                if qty > 0:
                    orders.append({"side": "sell", "symbol": sym, "qty": qty,
                                   "max_slippage_bps": 120})
        # Buys: top up underweight targets, respecting cash and impact.
        cash = state.cash
        for sym, want in sorted(targets.items(), key=lambda kv: -kv[1]):
            pos = state.positions.get(sym)
            value = state.value(sym, pos.qty) if pos else 0
            gap = want - value / state.equity
            if gap <= REBALANCE_GAP:
                continue
            spend = int(min(cash * 0.98, gap * state.equity))
            if spend < MIN_TRADE_FRAC * state.equity or spend <= 0:
                continue
            impact = state.impact_bps(sym, spend)
            if impact is not None and impact > 60:     # thin pool: halve once
                spend //= 2
                if spend <= 0:
                    continue
            orders.append({"side": "buy", "symbol": sym,
                           "notional_quote_units": spend, "max_slippage_bps": 120})
            cash -= spend
        return orders[:16]


_bot = Bot()
makefun_bars.run(_bot.on_batch)
