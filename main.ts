// v6 — "240-bar-high rider, sliced entries"
//
// A long-only momentum bot for the four xStocks (NVDAX, QQQX, SPYX, TSLAX).
// One idea, applied identically to every symbol:
//
//   * A symbol is "strong" when its 60-bar return is large next to its own
//     recent noise (12x the mean absolute 1-minute log-return), its 240-bar
//     return is above +50 bps, its close sits within 30 bps of its 240-bar
//     high, and its 60-bar average sits above its 240-bar average. All four
//     conditions must hold at once, so entries only fire on a genuine,
//     still-rising leg — never on a dead-cat bounce and never far below the
//     highs, where the day's chop lives.
//
//   * A fresh entry is bought in three slices (50% / 30% / 20% of the
//     symbol's size) over the next few bars while the signal stays strong.
//     Slicing does two jobs: it keeps the first bite small if the leg was a
//     head-fake, and it turns one ride into several filled orders.
//
//   * Each slice is its own tranche with its own entry price and peak.
//     Half of a tranche is sold when it is +250 bps in profit; the rest
//     rides a 100 bps trailing stop from its peak, with a -180 bps hard stop
//     and a 500-bar maximum hold. A 10-bar cooldown follows a full exit.
//
//   * Sizes are set per symbol from how far that symbol actually moves in a
//     day: NVDAX 480, TSLAX 300, QQQX 150, SPYX 150 USDC. The ETFs move so
//     little per minute that they only earn their keep on a strong leg.
//
// Everything is deterministic: no clock, no environment, no randomness.
// Decisions use only the bars and fills the harness has sent so far.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'TSLAX', 'QQQX', 'SPYX'] as const;
type Sym = (typeof SYMBOLS)[number];

// Target notional per symbol, in micro-USDC (6 decimals).
const SIZE: Record<Sym, bigint> = {
  NVDAX: 480_000_000n,
  TSLAX: 300_000_000n,
  QQQX: 150_000_000n,
  SPYX: 150_000_000n,
};
// Entry slices of SIZE, bought while the signal stays strong.
const SLICES = [50, 30, 20]; // percent of SIZE
const TOPUP_WINDOW = 4; // bars after the first slice in which later slices may buy

const K_ATR = 12; // 60-bar return must beat K_ATR * mean |1m return|
const RET240_MIN_BPS = 50; // 240-bar return must be above this (bps)
const NEAR_HIGH_BPS = 30; // close must be within this of the 240-bar high (bps)
const TAKE_HALF_BPS = 250; // sell half a tranche at this gain (bps)
const TRAIL_BPS = 100; // trailing stop from the tranche peak (bps)
const HARD_STOP_BPS = 180; // hard stop from the tranche entry (bps)
const MAX_HOLD = 500; // bars
const COOLDOWN = 10; // bars after a tranche fully exits
const MIN_BUY = 5_000_000n; // never buy less than 5 USDC of a slice
const MIN_NOTIONAL = 1_000_000n; // harness minimum: 1 USDC
const MAX_SLIPPAGE_BPS = 300;

interface Tranche {
  tag: string;
  qty: bigint; // filled quantity, raw units
  entry: number; // fill price, USDC per token
  peak: number; // highest close seen while held, USDC per token
  half: boolean; // the +250 bps half-sale already happened
  bar: number; // batch seq of the buy decision
  filled: boolean; // the buy fill has arrived
}

const closes = new Map<Sym, number[]>();
const tranches = new Map<Sym, Tranche[]>();
const cooldown = new Map<Sym, number>();
// Slice progress of the current entry per symbol: how many slices bought,
// and on which batch the first slice was decided.
const entryState = new Map<Sym, { done: number; bar: number }>();
let orderCounter = 0;

for (const s of SYMBOLS) {
  closes.set(s, []);
  tranches.set(s, []);
  cooldown.set(s, 0);
  entryState.set(s, { done: 0, bar: -1 });
}

function mean(values: number[]): number {
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

// Mean absolute 1-minute log-return over the last `n` bars, in bps.
function atrBps(c: number[], n: number): number {
  let sum = 0;
  for (let i = c.length - n; i < c.length; i++) {
    sum += Math.abs(Math.log(c[i] / c[i - 1]));
  }
  return (sum / n) * 10_000;
}

function returnBps(c: number[], n: number): number {
  return (c[c.length - 1] / c[c.length - 1 - n] - 1) * 10_000;
}

function sma(c: number[], n: number): number {
  return mean(c.slice(c.length - n));
}

function highOf(c: number[], n: number): number {
  let h = -Infinity;
  for (let i = c.length - n; i < c.length; i++) if (c[i] > h) h = c[i];
  return h;
}

// True when the symbol is on a strong, still-rising leg.
function isStrong(c: number[]): boolean {
  if (c.length < 242) return false;
  const a = atrBps(c, 60);
  const r60 = returnBps(c, 60);
  const r240 = returnBps(c, 240);
  const px = c[c.length - 1];
  const h240 = highOf(c, 240);
  return (
    r60 >= K_ATR * a &&
    r240 > RET240_MIN_BPS &&
    ((h240 - px) / h240) * 10_000 <= NEAR_HIGH_BPS &&
    sma(c, 60) > sma(c, 240)
  );
}

function freshTag(): string {
  orderCounter += 1;
  return `a${orderCounter}`;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    let spend = 0n; // buys decided in this reply, micro-USDC

    // Fold the new bars into the close history.
    for (const bar of batch.bars) {
      const sym = bar.symbol as Sym;
      if (!closes.has(sym)) continue;
      closes.get(sym)!.push(Number(bar.c) / 10_000_000);
    }

    // Fold the fills of the previous batch's orders into the tranches.
    for (const fill of batch.fills) {
      const sym = fill.symbol as Sym;
      if (!tranches.has(sym)) continue;
      const list = tranches.get(sym)!;
      if (fill.side === 'buy' && fill.status === 'filled') {
        const t = list.find((x) => x.tag === fill.client_id);
        if (t) {
          t.qty = BigInt(fill.qty);
          t.entry = Number(fill.price) / 10_000_000;
          t.peak = t.entry;
          t.filled = true;
        }
      } else if (fill.side === 'buy' && fill.status === 'rejected') {
        // The buy never happened: drop its pending tranche.
        const i = list.findIndex((x) => x.tag === fill.client_id);
        if (i >= 0) list.splice(i, 1);
      } else if (fill.side === 'sell' && fill.status === 'filled') {
        const base = fill.client_id.endsWith('h') || fill.client_id.endsWith('x')
          ? fill.client_id.slice(0, -1)
          : fill.client_id;
        const t = list.find((x) => x.tag === base);
        if (t) {
          t.qty -= BigInt(fill.qty);
          if (fill.client_id.endsWith('h')) t.half = true;
          if (fill.client_id.endsWith('x') || t.qty <= 0n) {
            const i = list.indexOf(t);
            if (i >= 0) list.splice(i, 1);
          }
        }
      }
    }
    // Drop pending tranches that never filled (defensive; fills arrive next batch).
    for (const sym of SYMBOLS) {
      const list = tranches.get(sym)!;
      for (let i = list.length - 1; i >= 0; i--) {
        if (!list[i].filled && state.seq - list[i].bar > 2) list.splice(i, 1);
      }
    }

    for (const sym of SYMBOLS) {
      const c = closes.get(sym)!;
      if (c.length < 242) continue;
      const px = c[c.length - 1];
      const list = tranches.get(sym)!;
      const strong = isStrong(c);
      const cd = cooldown.get(sym)!;
      if (cd > 0) cooldown.set(sym, cd - 1);

      // --- exits, one tranche at a time ---
      for (const t of [...list]) {
        if (!t.filled) continue;
        if (px > t.peak) t.peak = px;
        const gain = ((px - t.entry) / t.entry) * 10_000;
        const drawdown = ((t.peak - px) / t.peak) * 10_000;
        const age = state.seq - t.bar;
        if (gain >= TAKE_HALF_BPS && !t.half) {
          const halfQty = t.qty / 2n;
          if (halfQty > 0n && state.value(sym, halfQty) >= MIN_NOTIONAL) {
            orders.push({ side: 'sell', symbol: sym, qty: halfQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `${t.tag}h` });
            t.half = true; // the fill confirms the quantity change
          }
          continue;
        }
        if (drawdown >= TRAIL_BPS || gain <= -HARD_STOP_BPS || age >= MAX_HOLD) {
          if (t.qty > 0n) {
            orders.push({ side: 'sell', symbol: sym, qty: t.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `${t.tag}x` });
            const i = list.indexOf(t);
            if (i >= 0) list.splice(i, 1);
            cooldown.set(sym, COOLDOWN);
          }
        }
      }

      // --- entries ---
      const live = list.filter((t) => t.filled);
      const est = entryState.get(sym)!;
      if (list.length === 0) entryState.set(sym, { done: 0, bar: -1 });
      const spentCash = state.cash - spend;
      if (live.length > 0 && est.done > 0 && est.done < SLICES.length && state.seq - est.bar <= TOPUP_WINDOW && strong && cooldown.get(sym) === 0) {
        // Next slice of the current entry.
        const pct = SLICES[est.done];
        let amount = (SIZE[sym] * BigInt(pct)) / 100n;
        const room = state.weightRoom(sym);
        if (amount > room) amount = room;
        if (amount > spentCash) amount = spentCash;
        if (amount >= MIN_BUY) {
          const tag = freshTag();
          list.push({ tag, qty: 0n, entry: px, peak: px, half: false, bar: state.seq, filled: false });
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: tag });
          spend += amount;
          entryState.set(sym, { done: est.done + 1, bar: est.bar });
        }
      } else if (list.length === 0 && strong && cooldown.get(sym) === 0) {
        // Fresh entry: first slice.
        let amount = (SIZE[sym] * BigInt(SLICES[0])) / 100n;
        const room = state.weightRoom(sym);
        if (amount > room) amount = room;
        if (amount > spentCash) amount = spentCash;
        if (amount >= MIN_BUY) {
          const tag = freshTag();
          list.push({ tag, qty: 0n, entry: px, peak: px, half: false, bar: state.seq, filled: false });
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: tag });
          spend += amount;
          entryState.set(sym, { done: 1, bar: state.seq });
        }
      }
    }

    return orders;
  },
});
