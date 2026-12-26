// Hourly Solana bars bot: breadth-scaled trend following, vol-targeted.
// Long only; a symbol earns weight only with fast EMA above slow EMA and
// positive 24h momentum. Weight is inverse to hourly volatility, capped
// per symbol; total exposure scales with uptrend breadth. Rebalance only
// past a 3% weight gap so 10bps fees do not eat the edge, and halve
// exposure on a 12% drawdown, well before the 25% guardrail.
import { runBars } from './vendor/makefun-bars.ts';

const FAST = 12, SLOW = 48, HISTORY = 96;
const MAX_WEIGHT = 0.22, GAP = 0.05, MIN_FRAC = 0.01;
const closes = new Map<string, number[]>();
let peakEquity = 0n;

function ema(xs: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = xs[0];
  for (const x of xs.slice(1)) e += k * (x - e);
  return e;
}

function targets(state: any): Map<string, number> {
  const scores = new Map<string, number>();
  for (const sym of state.symbols.keys()) {
    const xs = closes.get(sym) ?? [];
    if (xs.length < SLOW + 2) continue;
    const window = xs.slice(-SLOW - 24);
    const mom24 = xs[xs.length - 1] / xs[xs.length - 25] - 1;
    const mom72 = xs.length >= 73 ? xs[xs.length - 1] / xs[xs.length - 73] - 1 : mom24;
    if (ema(window, FAST) <= ema(window, SLOW) * 1.001 || mom24 <= 0.003) continue;
    let sq = 0, n = 0;
    for (let i = Math.max(1, xs.length - 48); i < xs.length; i++) {
      const r = Math.log(xs[i] / xs[i - 1]);
      sq += r * r; n++;
    }
    const vol = Math.sqrt(sq / Math.max(1, n)) || 0.01;
    const strength = Math.min(2, Math.max(0.2, (mom24 + 0.5 * mom72) * 20));
    scores.set(sym, strength / Math.max(vol, 0.004));
  }
  const out = new Map<string, number>();
  if (!scores.size) return out;
  const breadth = scores.size / Math.max(1, state.symbols.size);
  const exposure = 0.35 + 0.60 * breadth;
  const total = [...scores.values()].reduce((a, b) => a + b, 0);
  for (const [s, v] of scores) out.set(s, Math.min(MAX_WEIGHT, exposure * v / total));
  return out;
}

await runBars({
  onBatch(state: any, batch: any) {
    for (const bar of batch.bars ?? []) {
      const xs = closes.get(bar.symbol) ?? [];
      xs.push(Number(bar.c));
      closes.set(bar.symbol, xs.slice(-HISTORY));
    }
    if (state.warmingUp || state.equity <= 0n || state.seq % 4 !== 0) return [];
    if (state.equity > peakEquity) peakEquity = state.equity;
    let want = targets(state);
    if (peakEquity > 0n && state.equity * 100n < peakEquity * 88n) {
      want = new Map([...want].map(([s, w]) => [s, w * 0.5]));
    }
    const equity = Number(state.equity);
    const orders: any[] = [];
    for (const sym of [...state.positions.keys()].sort()) {
      const pos = state.positions.get(sym);
      const value = Number(state.value(sym, pos.qty));
      const weight = value / equity;
      const target = want.get(sym) ?? 0;
      if (weight - target > GAP && value > 0) {
        const qty = BigInt(Math.floor(Number(pos.qty) * Math.min(1, (weight - target) / weight)));
        if (qty > 0n) orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: 120 });
      }
    }
    let cash = Number(state.cash);
    for (const [sym, target] of [...want].sort((a, b) => b[1] - a[1])) {
      const pos = state.positions.get(sym);
      const value = pos ? Number(state.value(sym, pos.qty)) : 0;
      const gap = target - value / equity;
      if (gap <= GAP) continue;
      let spend = Math.floor(Math.min(cash * 0.98, gap * equity));
      if (spend < MIN_FRAC * equity || spend <= 0) continue;
      const impact = state.impactBps(sym, BigInt(spend));
      if (impact !== null && impact > 60n) spend = Math.floor(spend / 2);
      if (spend <= 0) continue;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: BigInt(spend), max_slippage_bps: 120 });
      cash -= spend;
    }
    return orders.slice(0, 16);
  },
});
