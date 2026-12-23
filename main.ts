// Hourly Solana rotation bot for the agent-fun/bars-replay/v1 harness.
//
// Idea: over a 3-day hourly window, buy-and-hold is beaten by concentration
// plus exits, not by churn. This bot ranks the seven symbols by a blended
// cross-sectional momentum score (6h and 24h returns, EMA trend, penalised
// by realised volatility), holds the strongest few at capped weights, steps
// aside to cash when breadth is negative, and cuts any position that falls
// far enough from its post-entry peak. Rebalancing is infrequent and
// hysteresis-gated so the 15bps round-trip cost stays small. Everything is
// a pure function of the bars seen so far: no clock, no randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables -------------------------------------------------------------
const REBALANCE_EVERY = 6; // bars between full re-ranks
const HOLD_COUNT = 4; // strongest symbols kept
const MAX_WEIGHT = 0.24; // per-symbol target cap (harness cap is 0.25)
const MIN_TRADE_FRAC = 0.03; // ignore weight changes smaller than 3% of equity
const TRAIL_STOP = 0.1; // exit if close is 10% below the peak since entry
const HARD_STOP = 0.12; // exit if close is 12% below average entry price
const SLIPPAGE_BPS = 600; // generous bound: hourly memecoin opens gap hard
const FULL_EXPOSURE = 0.96; // keep a small cash buffer for fees/rounding

// ---- per-symbol history ---------------------------------------------------
interface Series {
  closes: number[]; // normalised closes, oldest first
  peakSinceEntry: number; // highest close while held (0 when flat)
}

const series = new Map<string, Series>();
let peakEquity = 0;
let barsSeen = 0;

function seriesFor(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], peakSinceEntry: 0 };
    series.set(symbol, s);
  }
  return s;
}

/** Return over the last `lookback` bars, or over all history if shorter. */
function ret(closes: number[], lookback: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  const back = Math.min(lookback, n - 1);
  const then = closes[n - 1 - back]!;
  return then > 0 ? closes[n - 1]! / then - 1 : 0;
}

function ema(closes: number[], span: number): number {
  const k = 2 / (span + 1);
  let v = closes[0]!;
  for (let i = 1; i < closes.length; i++) v = closes[i]! * k + v * (1 - k);
  return v;
}

/** Stdev of hourly log returns over the last `lookback` bars. */
function volatility(closes: number[], lookback: number): number {
  const n = closes.length;
  const from = Math.max(1, n - lookback);
  if (n - from < 3) return 0.02;
  let mean = 0;
  const rs: number[] = [];
  for (let i = from; i < n; i++) {
    const r = Math.log(closes[i]! / closes[i - 1]!);
    rs.push(r);
    mean += r;
  }
  mean /= rs.length;
  let sq = 0;
  for (const r of rs) sq += (r - mean) * (r - mean);
  return Math.sqrt(sq / rs.length);
}

/**
 * Momentum score: fast and slow returns, an EMA-trend term, all scaled down
 * for jumpy symbols so a single wild spike does not dominate the book.
 */
function score(closes: number[]): number {
  const fast = ret(closes, 6);
  const slow = ret(closes, 24);
  const trend = closes.length >= 8 ? ema(closes, 6) / ema(closes, 18) - 1 : 0;
  const vol = volatility(closes, 24);
  const raw = 0.5 * fast + 0.35 * slow + 0.9 * trend;
  return raw / (1 + 6 * vol);
}

// ---- target weights -------------------------------------------------------
function targetWeights(state: BarsState): Map<string, number> {
  const symbols = [...state.symbols.keys()].sort();
  const scored = symbols
    .filter((sym) => seriesFor(sym).closes.length >= 2)
    .map((sym) => ({ sym, s: score(seriesFor(sym).closes) }))
    .sort((a, b) => b.s - a.s || (a.sym < b.sym ? -1 : 1));

  const targets = new Map<string, number>();
  if (scored.length === 0) return targets;

  // With almost no history (no warm-up), start like buy-and-hold — equal
  // weight everything — then let the ranking take over as bars accumulate.
  const history = Math.max(...scored.map((x) => seriesFor(x.sym).closes.length));
  if (history < 7) {
    const w = Math.min(MAX_WEIGHT, FULL_EXPOSURE / scored.length);
    for (const x of scored) targets.set(x.sym, w);
    return targets;
  }

  // A small positive threshold keeps the bot from paying fees to buy noise:
  // a symbol must show real momentum, not merely rank first in a flat tape.
  const positive = scored.filter((x) => x.s > 0.003).slice(0, HOLD_COUNT);
  if (positive.length === 0) return targets; // breadth dead: sit in cash

  // Exposure follows breadth: the share of symbols with positive momentum,
  // floored so a single strong leader still gets a real position.
  const breadth = scored.filter((x) => x.s > 0).length / scored.length;
  let exposure = FULL_EXPOSURE * Math.max(0.35, breadth);

  // Drawdown brake: shrink the book as equity falls from its peak, so the
  // 25% guardrail is never in danger.
  const equityNow = Number(state.equity);
  if (peakEquity > 0) {
    const dd = 1 - equityNow / peakEquity;
    if (dd > 0.14) exposure *= 0.35;
    else if (dd > 0.08) exposure *= 0.6;
  }

  // Weight by score share, then cap-and-redistribute once.
  const total = positive.reduce((acc, x) => acc + x.s, 0);
  let leftover = 0;
  for (const x of positive) {
    let w = (exposure * x.s) / total;
    if (w > MAX_WEIGHT) {
      leftover += w - MAX_WEIGHT;
      w = MAX_WEIGHT;
    }
    targets.set(x.sym, w);
  }
  if (leftover > 0) {
    const room = positive.filter((x) => (targets.get(x.sym) ?? 0) < MAX_WEIGHT);
    for (const x of room) {
      const add = Math.min(leftover / room.length, MAX_WEIGHT - (targets.get(x.sym) ?? 0));
      targets.set(x.sym, (targets.get(x.sym) ?? 0) + add);
    }
  }
  return targets;
}

// ---- order construction ---------------------------------------------------
function ordersToward(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  if (equity <= 0) return orders;
  const minNotional = Number(state.hello.fees.min_notional_quote_units);
  let cash = Number(state.cash);

  // Sells first: proceeds do not fund buys in the same reply, so trim every
  // overweight / dropped position now and deploy the cash on later bars.
  for (const [sym, pos] of [...state.positions.entries()].sort()) {
    if (pos.qty <= 0n) continue;
    const value = Number(state.value(sym, pos.qty));
    const targetValue = (targets.get(sym) ?? 0) * equity;
    const excess = value - targetValue;
    if (excess < MIN_TRADE_FRAC * equity && targetValue > 0) continue;
    if (excess <= 0) continue;
    const frac = Math.min(1, excess / value);
    const qty = frac >= 0.999 ? pos.qty : BigInt(Math.floor(Number(pos.qty) * frac));
    if (qty <= 0n) continue;
    if (frac < 0.999 && excess < minNotional) continue;
    orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: SLIPPAGE_BPS });
    if (frac >= 0.999) seriesFor(sym).peakSinceEntry = 0;
  }

  // Buys sized from cash on hand only, strongest target first.
  const buys = [...targets.entries()]
    .map(([sym, w]) => {
      const held = state.positions.get(sym)?.qty ?? 0n;
      const heldValue = Number(state.value(sym, held));
      return { sym, deficit: w * equity - heldValue };
    })
    .filter((b) => b.deficit > MIN_TRADE_FRAC * equity)
    .sort((a, b) => b.deficit - a.deficit || (a.sym < b.sym ? -1 : 1));

  for (const b of buys) {
    const room = Number(state.weightRoom(b.sym));
    const spend = Math.min(b.deficit, cash, room);
    if (spend < Math.max(minNotional, MIN_TRADE_FRAC * equity * 0.5)) continue;
    orders.push({
      side: 'buy',
      symbol: b.sym,
      notional_quote_units: BigInt(Math.floor(spend)),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    cash -= spend;
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

/** Immediate exits that should not wait for the next rebalance. */
function stopOrders(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [sym, pos] of [...state.positions.entries()].sort()) {
    if (pos.qty <= 0n) continue;
    const s = seriesFor(sym);
    const closes = s.closes;
    if (closes.length === 0) continue;
    const last = closes[closes.length - 1]!;
    if (last > s.peakSinceEntry) s.peakSinceEntry = last;
    const value = Number(state.value(sym, pos.qty));
    const cost = Number(pos.cost);
    const trailedOut = s.peakSinceEntry > 0 && last < s.peakSinceEntry * (1 - TRAIL_STOP);
    const stoppedOut = cost > 0 && value < cost * (1 - HARD_STOP);
    if (trailedOut || stoppedOut) {
      orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      s.peakSinceEntry = 0;
    }
  }
  return orders;
}

// Remember the last computed targets so cash freed by sells can be deployed
// on the bars between rebalances without re-ranking (and churning) hourly.
let lastTargets = new Map<string, number>();

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (meta === undefined) continue;
      const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (close > 0) seriesFor(bar.symbol).closes.push(close);
    }
    barsSeen++;
    const equityNow = Number(state.equity);
    if (equityNow > peakEquity) peakEquity = equityNow;

    if (state.warmingUp) return [];

    const stops = stopOrders(state);
    const stopped = new Set(stops.map((o) => o.symbol));
    for (const sym of stopped) lastTargets.delete(sym);

    const isRebalance = (barsSeen - 1) % REBALANCE_EVERY === 0;
    if (isRebalance) lastTargets = targetWeights(state);

    // On non-rebalance bars only top up underweight targets with idle cash;
    // trimming waits for the rebalance so winners can run.
    let orders: OrderInput[];
    if (isRebalance) {
      orders = ordersToward(state, lastTargets);
    } else {
      const equity = Number(state.equity);
      const idleCash = Number(state.cash) > 0.08 * equity;
      orders = idleCash ? ordersToward(state, lastTargets).filter((o) => o.side === 'buy') : [];
    }

    const merged = [...stops, ...orders.filter((o) => !stopped.has(o.symbol))];
    return merged.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
