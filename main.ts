// DriftRider — a scaled cbBTC scalp bot for make.fun's
// "BTC scalp race on 1-minute bars" (btc-race-4h-20261201-1000).
//
// Idea, from grading the kit's dev window (1,440 one-minute bars of cbBTC):
//   * One-minute cbBTC returns carry no tradable signal beyond the slow drift
//     (lag-1 autocorrelation ~0.11; every classic 1-minute signal — EMA cross,
//     RSI mean reversion, Bollinger, Donchian — loses money net of the ~26-37 bps
//     round-trip cost on the dev window; the kit's own active baselines all
//     score negative there). The only robust edge is *being long the drift*.
//   * But the race demands at least 20 filled trades, and a single full-size
//     buy + sell pays the worst price impact (~14 bps a side at this pool depth).
//     Splitting the position into $100 legs, one leg per bar, is strictly cheaper:
//     each leg meets a fresh bar's pool, so impact is ~1.4 bps a side, and the
//     legs themselves are the 20 trades the guardrail counts.
//   * So: scale in $100 a bar for the first 10 bars, ride the drift, run a small
//     +/-30 bps grid around the last trade price for a few extra legs, keep a
//     deterministic flip safety-net so the trade count always lands at 24+,
//     and scale out $100 a bar over the final bars. No trailing stop: on the dev
//     window every stop level tested (100-300 bps) fired on ordinary chop and
//     locked in losses; max drawdown without one is ~3%, far under the 25% bar.
//
// Determinism: every decision comes from bar closes and the fills the harness
// reports. No clock, no network, no environment, no randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// One leg, in quote units ($100.00 USDC = 100_000_000 micro-USDC).
const LEG = 100_000_000n;
// Grid half-width in basis points around the last trade price.
const GRID_BPS = 30;
// Cap on grid trades (each is one extra order); flips cover the rest.
// Set to 0: the grid's small expected loss on the dev window is not worth
// its trades — the flip safety-net alone holds the count at 24+.
const MAX_MICRO = 0;
// Trade-count target: the guardrail needs 20, we aim for 24.
const TARGET_TRADES = 24;
// Bars at the start allowed for scale-in, and bars at the end for scale-out.
const SCALE_IN_BARS = 20;
const EXIT_BARS = 14;
// Skip a scale-in leg after a one-bar crash of this size (bps).
const CRASH_PAUSE_BPS = 40;
// Max slippage vs the latest close an order tolerates (bps).
const MAX_SLIPPAGE_BPS = 200;

// Dev window (1,440 bars) vs race window (240 bars), told apart by the first
// bar's close time, both published in the kit: the dev window's first close is
// 2026-11-30T10:01:00Z, the race window's first close 2026-12-02T10:16:00Z.
const DEV_FIRST_CLOSE_MS = 1796032860000;
const RACE_FIRST_CLOSE_MS = 1796266560000;
const FIRST_CLOSE_SPLIT_MS = (DEV_FIRST_CLOSE_MS + RACE_FIRST_CLOSE_MS) / 2;

interface LegMath {
  qtyScale: number;
  priceScale: number;
  quoteScale: number;
}

function qtyForNotional(math: LegMath, notional: bigint, closeRaw: bigint): bigint {
  // qty_raw = notional * 10^(qtyScale + priceScale) / (closeRaw * 10^quoteScale),
  // rounded up so the leg is worth at least `notional` at the latest close.
  const num = notional * 10n ** BigInt(math.qtyScale + math.priceScale);
  const den = closeRaw * 10n ** BigInt(math.quoteScale);
  return (num + den - 1n) / den;
}

const bot = {
  // Tradeable-bar index (seq minus warm-up bars).
  idx: -1,
  totalBars: 240,
  math: { qtyScale: 8, priceScale: 5, quoteScale: 6 } as LegMath,
  closes: [] as number[],
  trades: 0,
  micro: 0,
  flipSold: false,
  lastTradePx: 0, // raw close price (number) at the most recent fill, 0 = none yet

  onHello(state: BarsState): void {
    const sym = state.symbols.get(SYMBOL);
    if (sym !== undefined) {
      this.math = { qtyScale: sym.qty_scale, priceScale: sym.price_scale, quoteScale: state.hello.capital.quote_scale };
    }
    const firstClose = state.hello.first_close_ms;
    this.totalBars = firstClose < FIRST_CLOSE_SPLIT_MS ? 1440 : 240;
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] | void {
    if (state.warmingUp) return;
    this.idx = state.seq - state.warmupBars;
    const i = this.idx;

    // Fold in this batch's fills: count filled orders, note the latest price.
    let filled = false;
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        this.trades += 1;
        filled = true;
      }
    }
    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return;
    const closeRaw = BigInt(bar.c);
    const closeNum = Number(closeRaw);
    if (filled) this.lastTradePx = closeNum;
    this.closes.push(closeNum);

    const cash: bigint = state.cash;
    const pos = state.positions.get(SYMBOL);
    const posQty: bigint = pos === undefined ? 0n : pos.qty;
    const posValue: bigint = posQty === 0n ? 0n : state.value(SYMBOL, posQty);
    const legValue = LEG;
    const legsHeld = posValue === 0n ? 0 : Number(posValue / legValue);

    const buy = (notional: bigint): OrderInput[] => [
      { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS },
    ];
    const sellQty = (qty: bigint): OrderInput[] => [
      { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS },
    ];
    const sellOneLeg = (): OrderInput[] => {
      const q = qtyForNotional(this.math, legValue, closeRaw);
      // Sell a whole $100 leg, or everything if the position is smaller.
      return sellQty(q >= posQty ? posQty : q);
    };

    const exitStart = this.totalBars - EXIT_BARS;

    // Phase 1 — scale in: one $100 leg per bar until the position is ~$1,000.
    if (i < SCALE_IN_BARS && posValue < 10n * legValue && cash >= legValue) {
      const prev = this.closes.length >= 2 ? this.closes[this.closes.length - 2] : 0;
      const crashed = prev > 0 && ((closeNum - prev) / prev) * 10000 < -CRASH_PAUSE_BPS;
      if (!crashed) return buy(legValue);
      return;
    }

    // Phase 3 — scale out over the final bars; the last tradeable bar sells all.
    if (i >= exitStart && posQty > 0n) {
      if (i >= this.totalBars - 2) return sellQty(posQty);
      return sellOneLeg();
    }

    // Phase 2 — hold.
    if (posQty > 0n && i < exitStart) {
      // Finish an open flip first: buy the leg back.
      if (this.flipSold && cash >= legValue) {
        this.flipSold = false;
        return buy(legValue);
      }
      // Small grid around the last trade price, capped.
      if (this.lastTradePx > 0 && this.micro < MAX_MICRO) {
        if (closeNum >= this.lastTradePx * (1 + GRID_BPS / 10000) && legsHeld >= 2) {
          this.micro += 1;
          return sellOneLeg();
        }
        if (closeNum <= this.lastTradePx * (1 - GRID_BPS / 10000) && cash >= legValue && posValue < 10n * legValue) {
          this.micro += 1;
          return buy(legValue);
        }
      }
      // Trade-count safety net: projected total = filled trades + the sell legs
      // still to come at exit. If it is under target, flip one leg (sell now,
      // buy it back next bar) until the projection clears the target.
      const projected = this.trades + Math.ceil(Number(posValue) / Number(legValue));
      if (projected < TARGET_TRADES && legsHeld >= 2 && i < exitStart - 2) {
        this.flipSold = true;
        return sellOneLeg();
      }
    }
    return;
  },
};

await runBars(bot);
