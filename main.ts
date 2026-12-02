// Stocks race bot: drift core + tactical satellite.
//
// Idea (from the dev window, 2026-12-01T04:01Z -> 2026-12-02T04:00Z):
//   - One-minute moves are tiny (median |1m| 0-2 bps) and a full-size round
//     trip costs ~37 bps, so frequent trading loses to fees. The only
//     reliable edge is the drift: over the dev window TSLAX +1.33%,
//     QQQX +0.51%, SPYX +0.22%, NVDAX +0.15%.
//   - Core: after 180 bars (skipping the choppy open), buy and hold the
//     highest-drift assets: TSLAX 50%, QQQX 25%, NVDAX 12.5% of the
//     starting capital. Held to the end; never sold tactically.
//   - Satellite: the remaining cash trades only two high-conviction
//     signals, each sized small and exited on take-profit / stop-loss /
//     max hold:
//       * dip: a symbol's 15-bar return <= -40 bps -> buy 10% of equity,
//         TP +150 bps, SL -50 bps, hold 120 bars. Sharp 15-minute drops
//         bounce on average (+25 bps gross over the next hour).
//       * cross: QQQX's 15-bar return >= +20 bps -> buy TSLAX at 25% of
//         equity, TP +150 bps, SL -60 bps, hold 120 bars. QQQX's pool
//         trades rarely, so when it jumps the other pools follow; QQQX
//         jumps lead TSLAX by ~+65 bps over the next hour.
//     A 15-bar cooldown per symbol after a satellite exit stops
//     re-entry whipsaw.
//   - Buys are capped by cash on hand and by the 50%-of-equity weight
//     cap (weight room). max_slippage_bps is left wide open (10000);
//     a rejected order is simply retried / dropped, never fatal.
//   - Fully deterministic: every decision comes from bar closes and
//     fill reports only. No clock, no network, no randomness.
//
// Backtest (Python replica of the same rules, fills at next open,
// ~18.4 bps per side): net PnL +$7.31, 21 trades, max drawdown 1.7%
// on the dev window (vs buy-and-hold +$1.96 / 4 trades and every
// active baseline negative).

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const BPS = 10_000n;
const MAX_SLIPPAGE_BPS = 10_000;

// Core: buy after this many trading bars, weights in bps of starting capital.
const CORE_DELAY_BARS = 180;
const CORE_WEIGHTS_BPS: Readonly<Record<string, number>> = {
  TSLAX: 5000,
  QQQX: 2500,
  NVDAX: 1250,
};

// Satellite signals.
const DIP_LOOKBACK = 15;
const DIP_THRESHOLD_BPS = -40;
const DIP_SIZE_BPS = 1000; // 10% of equity
const DIP_TP_BPS = 250;
const DIP_SL_BPS = 50;
const DIP_HOLD_BARS = 120;

const CROSS_LOOKBACK = 15;
const CROSS_SYMBOL = 'QQQX';
const CROSS_THRESHOLD_BPS = 20;
const CROSS_TARGET = 'TSLAX';
const CROSS_SIZE_BPS = 2500; // 25% of equity
const CROSS_TP_BPS = 150;
const CROSS_SL_BPS = 60;
const CROSS_HOLD_BARS = 120;

const COOLDOWN_BARS = 15;

interface SatPos {
  qty: bigint;
  entry: bigint;
  peak: bigint;
  entryBar: number;
  tpBps: number;
  slBps: number;
  holdBars: number;
}

interface PendingBuy {
  symbol: string;
  tpBps: number;
  slBps: number;
  holdBars: number;
}

// Per-symbol close history, indexed by batch seq (null when the symbol
// had no bar that minute).
const history = new Map<string, (bigint | null)[]>();
// Core quantities filled, by symbol.
const coreQty = new Map<string, bigint>();
// Core symbols still waiting for a fill (retry until the retry window ends).
const corePending = new Set<string>();
let coreSent = false;
// Open satellite positions, by symbol.
const sat = new Map<string, SatPos>();
// Satellite buys sent but not yet filled, keyed by client_id.
const pendingBuys = new Map<string, PendingBuy>();
// Satellite sells sent but not yet filled, by symbol.
const pendingSells = new Set<string>();
// Last batch seq a satellite position of the symbol exited.
const lastExit = new Map<string, number>();
let orderCounter = 1;

/** Basis-point return of `symbol` over `lookback` batches ending at `seq`, or null. */
function retBps(symbol: string, seq: number, lookback: number): bigint | null {
  const closes = history.get(symbol);
  if (closes === undefined) return null;
  const now = closes[seq];
  const then = closes[seq - lookback];
  if (now === null || now === undefined || then === null || then === undefined || then === 0n) return null;
  return ((now - then) * BPS) / then;
}

function nextId(prefix: string): string {
  return `${prefix}${orderCounter++}`;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const orders: OrderInput[] = [];
    const inBatch = new Set(batch.bars.map((b) => b.symbol));

    // --- Fold in this batch's bars (history) and fills (positions). ---
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(inBatch.has(symbol) ? state.close(symbol) : null);
      history.set(symbol, closes);
    }
    for (const fill of batch.fills) {
      const id = fill.client_id;
      if (id.startsWith('core-')) {
        const symbol = id.slice(5);
        corePending.delete(symbol);
        if (fill.status === 'filled') coreQty.set(symbol, BigInt(fill.qty));
      } else if (id.startsWith('satB-')) {
        const pending = pendingBuys.get(id);
        pendingBuys.delete(id);
        if (pending !== undefined && fill.status === 'filled') {
          const entry = BigInt(fill.price);
          sat.set(pending.symbol, {
            qty: BigInt(fill.qty),
            entry,
            peak: entry,
            entryBar: state.seq,
            tpBps: pending.tpBps,
            slBps: pending.slBps,
            holdBars: pending.holdBars,
          });
        }
      } else if (id.startsWith('satS-')) {
        const symbol = id.slice(5).split('-')[0]!;
        pendingSells.delete(symbol);
        if (fill.status === 'filled') {
          sat.delete(symbol);
          lastExit.set(symbol, state.seq);
        }
      }
    }

    if (state.warmingUp) return [];

    // Trading-bar index (0-based, excluding warm-up batches).
    const t = state.seq - state.warmupBars;
    // Cash left to spend on buys in this reply (sells never fund buys).
    let cashLeft = state.cash;

    // --- Core buys (once, at the delay bar; retry briefly if rejected). ---
    if (!coreSent || corePending.size > 0) {
      if (t >= CORE_DELAY_BARS && t < CORE_DELAY_BARS + 120) {
        for (const symbol of Object.keys(CORE_WEIGHTS_BPS)) {
          if (coreQty.has(symbol) || corePending.has(symbol)) continue;
          const weightBps = CORE_WEIGHTS_BPS[symbol]!;
          let notion = (BigInt(weightBps) * BigInt(state.hello.capital.quote_units)) / BPS;
          const room = state.weightRoom(symbol);
          if (notion > room) notion = room;
          if (notion > cashLeft) notion = cashLeft;
          if (notion < BigInt(state.hello.fees.min_notional_quote_units)) continue;
          const id = `core-${symbol}`;
          corePending.add(symbol);
          orders.push({ side: 'buy', symbol, notional_quote_units: notion, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          cashLeft -= notion;
        }
        coreSent = true;
      }
    }

    // --- Satellite exits: take-profit / stop-loss / max hold. ---
    for (const [symbol, p] of sat) {
      if (pendingSells.has(symbol)) continue;
      const close = state.close(symbol);
      if (close === null) continue;
      if (close > p.peak) p.peak = close;
      const gainBps = ((close - p.entry) * BPS) / p.entry;
      const lossBps = ((p.entry - close) * BPS) / p.entry;
      const held = state.seq - p.entryBar;
      if (gainBps >= BigInt(p.tpBps) || lossBps >= BigInt(p.slBps) || held >= p.holdBars) {
        const id = nextId(`satS-${symbol}-`);
        pendingSells.add(symbol);
        orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      }
    }

    // --- Satellite entries: cross signal first, then dip. ---
    for (const { symbol } of state.hello.symbols) {
      if (sat.has(symbol) || pendingSells.has(symbol)) continue;
      if ([...pendingBuys.values()].some((p) => p.symbol === symbol)) continue;
      const last = lastExit.get(symbol);
      if (last !== undefined && state.seq - last < COOLDOWN_BARS) continue;

      let sizeBps: number | null = null;
      let tpBps = 0;
      let slBps = 0;
      let holdBars = 0;
      if (symbol === CROSS_TARGET) {
        const cross = retBps(CROSS_SYMBOL, state.seq, CROSS_LOOKBACK);
        if (cross !== null && cross >= BigInt(CROSS_THRESHOLD_BPS)) {
          sizeBps = CROSS_SIZE_BPS;
          tpBps = CROSS_TP_BPS;
          slBps = CROSS_SL_BPS;
          holdBars = CROSS_HOLD_BARS;
        }
      }
      if (sizeBps === null) {
        const dip = retBps(symbol, state.seq, DIP_LOOKBACK);
        if (dip !== null && dip <= BigInt(DIP_THRESHOLD_BPS)) {
          sizeBps = DIP_SIZE_BPS;
          tpBps = DIP_TP_BPS;
          slBps = DIP_SL_BPS;
          holdBars = DIP_HOLD_BARS;
        }
      }
      if (sizeBps === null) continue;

      let notion = (BigInt(sizeBps) * state.equity) / BPS;
      const room = state.weightRoom(symbol);
      if (notion > room) notion = room;
      if (notion > cashLeft) notion = cashLeft;
      if (notion < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      const id = nextId('satB-');
      pendingBuys.set(id, { symbol, tpBps, slBps, holdBars });
      orders.push({ side: 'buy', symbol, notional_quote_units: notion, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      cashLeft -= notion;
    }

    return orders;
  },
});
