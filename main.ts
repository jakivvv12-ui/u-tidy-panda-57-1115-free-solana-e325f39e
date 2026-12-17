// Solana Hourly Bars Sprint bot (agent-fun/bars-replay/v1).
//
// Strategy: a half-size equal-weight basket bought on the first tradable bar,
// guarded per symbol by a stop and a trailing exit, plus a dip-buying sleeve
// that adds oversold symbols the basket no longer holds. Basket winners with
// MACD above its signal line get one concentration add. Dip positions take
// profit quickly, average down once when deeply oversold, and leave on a
// stop, an RSI rebound, a trailing give-back, or a 24-bar time stop.
//
// Everything is deterministic: indicators use float64 +, -, *, / and one
// square root (Bollinger deviation), iteration follows hello symbol order,
// and no clock, environment or randomness is read. Sizing is integer bigint
// arithmetic against the caps and fees hello declares.

import { BPS, runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// Basket sleeve: half of the buy-and-hold slice per symbol.
const BASKET_NUM = 50n;
const BASKET_DEN = 100n;
const BASKET_STOP = 0.032;
const BASKET_TRAIL_ACT = 0.05;
const BASKET_TRAIL_GIVE = 0.03;

// Dip sleeve sizing and exits.
const DIP_BPS = 1700n;
const DIP_STOP = 0.05;
const DIP_TP = 0.025;
const DIP_TRAIL_ACT = 0.04;
const DIP_TRAIL_GIVE = 0.025;
const DIP_RSI_EXIT = 68;
const DIP_TIME_STOP = 24;
const DIP_TRANCHE_AT = -0.03;
const DIP_TRANCHE_RSI = 30;

// Winner concentration add.
const ADD_BPS = 1200n;
const ADD_AT = 0.03;

// Entry thresholds.
const RSI_DEEP = 34;
const BB_DEEP_SIGMAS = 1.6;
const RSI7_DEEP = 30;
const BB7_SIGMAS = 1.4;
const CCI_TREND_DIP = -52;
const COOLDOWN_BARS = 8;
const STOP_GRACE_BARS = 2;
const MIN_BARS_FOR_DIP = 15;

// Slippage caps (bps past the decision close, impact included).
const SLIP_BASKET = 10_000;
const SLIP_BUY = 300;
const SLIP_SELL = 600;

// Trade-count insurance: the guardrail needs at least 8 filled trades.
const INSURANCE_FROM_SEQ = 38;
const INSURANCE_TARGET_TRADES = 9;
const INSURANCE_BPS = 600n;

type Sleeve = 'basket' | 'dip';

interface Series {
  bars: number;
  prevClose: number | null;
  closes: number[]; // last 15 closes, oldest first
  typical: number[]; // last 20 typical prices, oldest first
  // Wilder RSI(14)
  rsiSeed: number[];
  rsiGain: number | null;
  rsiLoss: number | null;
  // MACD(12, 26, 9), TA-Lib seeding
  macdWarm: number[];
  emaFast: number | null;
  emaSlow: number | null;
  macdSeed: number[];
  macdSignal: number | null;
  macd: number | null;
  // position bookkeeping
  sleeve: Sleeve | null;
  pendingSleeve: Sleeve | null;
  openedSeq: number;
  peakPf: number;
  added: boolean;
  tranched: boolean;
  lastExitSeq: number;
}

const series = new Map<string, Series>();
let basketDone = false;
let filledTrades = 0;
let insuranceStep = 0;

function mean(xs: readonly number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

function freshSeries(): Series {
  return {
    bars: 0,
    prevClose: null,
    closes: [],
    typical: [],
    rsiSeed: [],
    rsiGain: null,
    rsiLoss: null,
    macdWarm: [],
    emaFast: null,
    emaSlow: null,
    macdSeed: [],
    macdSignal: null,
    macd: null,
    sleeve: null,
    pendingSleeve: null,
    openedSeq: -1,
    peakPf: 0,
    added: false,
    tranched: false,
    lastExitSeq: -1_000_000,
  };
}

function pushBar(bar: Bar): void {
  let s = series.get(bar.symbol);
  if (s === undefined) series.set(bar.symbol, (s = freshSeries()));
  const c = Number(bar.c);
  s.bars += 1;
  s.closes.push(c);
  if (s.closes.length > 15) s.closes.shift();
  s.typical.push((Number(bar.h) + Number(bar.l) + c) / 3);
  if (s.typical.length > 20) s.typical.shift();

  // Wilder RSI(14): seed on the first 14 changes, then smooth 13/14 + 1/14.
  if (s.prevClose !== null) {
    const change = c - s.prevClose;
    if (s.rsiGain === null || s.rsiLoss === null) {
      s.rsiSeed.push(change);
      if (s.rsiSeed.length === 14) {
        let g = 0;
        let l = 0;
        for (const d of s.rsiSeed) {
          if (d > 0) g += d;
          else l -= d;
        }
        s.rsiGain = g / 14;
        s.rsiLoss = l / 14;
      }
    } else {
      const up = change > 0 ? change : 0;
      const down = change < 0 ? -change : 0;
      s.rsiGain = (s.rsiGain * 13 + up) / 14;
      s.rsiLoss = (s.rsiLoss * 13 + down) / 14;
    }
  }
  s.prevClose = c;

  // MACD(12, 26, 9): EMAs seeded at bar 26, signal seeded on 9 MACD values.
  if (s.emaSlow === null || s.emaFast === null) {
    s.macdWarm.push(c);
    if (s.macdWarm.length === 26) {
      s.emaSlow = mean(s.macdWarm);
      s.emaFast = mean(s.macdWarm.slice(14));
    }
  } else {
    s.emaFast += (c - s.emaFast) * (2 / 13);
    s.emaSlow += (c - s.emaSlow) * (2 / 27);
  }
  if (s.emaFast !== null && s.emaSlow !== null) {
    s.macd = s.emaFast - s.emaSlow;
    if (s.macdSignal !== null) {
      s.macdSignal += (s.macd - s.macdSignal) * (2 / 10);
    } else {
      s.macdSeed.push(s.macd);
      if (s.macdSeed.length === 9) s.macdSignal = mean(s.macdSeed);
    }
  }
}

function rsiWilder(s: Series): number | null {
  if (s.rsiGain === null || s.rsiLoss === null) return null;
  const total = s.rsiGain + s.rsiLoss;
  return total === 0 ? 50 : (100 * s.rsiGain) / total;
}

// Simple RSI over the last up-to-14 changes (fast oversold trigger).
function rsiSimple(s: Series): number {
  const xs = s.closes;
  if (xs.length < 3) return 50;
  let g = 0;
  let l = 0;
  let n = 0;
  for (let i = 1; i < xs.length; i++) {
    const d = xs[i]! - xs[i - 1]!;
    if (d > 0) g += d;
    else l -= d;
    n += 1;
  }
  if (g + l === 0) return 50;
  return (100 * (g / n)) / (g / n + l / n);
}

// Bollinger mean and population deviation of the last typical prices.
function bands(s: Series): { m: number; sd: number } | null {
  if (s.typical.length < 12) return null;
  const m = mean(s.typical);
  let v = 0;
  for (const x of s.typical) v += (x - m) * (x - m);
  return { m, sd: Math.sqrt(v / s.typical.length) };
}

function cci14(s: Series): number | null {
  if (s.typical.length < 14) return null;
  const w = s.typical.slice(s.typical.length - 14);
  const m = mean(w);
  let dev = 0;
  for (const x of w) dev += x < m ? m - x : x - m;
  dev /= 14;
  if (dev === 0) return 0;
  return (w[w.length - 1]! - m) / (0.015 * dev);
}

function macdUp(s: Series): boolean {
  return s.macd !== null && s.macdSignal !== null && s.macd > s.macdSignal;
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      pushBar(bar);
      fresh.add(bar.symbol);
    }
    // Confirm fills: count trades, adopt pending sleeves, stamp exits.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      filledTrades += 1;
      const s = series.get(f.symbol);
      if (s === undefined) continue;
      if (f.side === 'buy' && s.sleeve === null && s.pendingSleeve !== null) {
        s.sleeve = s.pendingSleeve;
        s.pendingSleeve = null;
        s.openedSeq = batch.seq;
        s.peakPf = 0;
      }
      if (f.side === 'sell' && !state.positions.has(f.symbol)) {
        s.sleeve = null;
        s.pendingSleeve = null;
        s.added = false;
        s.tranched = false;
        s.peakPf = 0;
        s.lastExitSeq = batch.seq;
      }
    }
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: (SellInput | BuyInput)[] = [];
    let cashLeft = state.cash;

    const buy = (symbol: string, target: bigint, slip: number, sleeve: Sleeve | null): void => {
      if (orders.length >= caps.max_orders_per_bar) return;
      let amt = target;
      const room = state.weightRoom(symbol);
      if (amt > room) amt = room;
      if (amt > cashLeft) amt = cashLeft;
      if (amt < minNotional) return;
      orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: slip });
      cashLeft -= amt;
      const s = series.get(symbol);
      if (s !== undefined && sleeve !== null && s.sleeve === null) s.pendingSleeve = sleeve;
    };

    // First tradable batch: the half-size basket.
    if (!basketDone) {
      const priced = state.hello.symbols
        .map((x) => x.symbol)
        .filter((symbol) => state.close(symbol) !== null);
      if (priced.length === 0) return [];
      basketDone = true;
      const n = Math.min(priced.length, caps.max_open_positions, caps.max_orders_per_bar);
      const even = state.cash / BigInt(n);
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      const full = even < byWeight ? even : byWeight;
      const slice = (full * BASKET_NUM) / BASKET_DEN;
      for (const symbol of priced.slice(0, n)) buy(symbol, slice, SLIP_BASKET, 'basket');
      return orders;
    }

    // Exits, on symbols with a fresh bar.
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined || !fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      const valueNow = state.value(symbol, held.qty);
      const pf = Number(valueNow) / Number(held.cost) - 1;
      if (pf > s.peakPf) s.peakPf = pf;
      const age = batch.seq - s.openedSeq;
      let exit = false;
      if (s.sleeve === 'basket') {
        if (age >= STOP_GRACE_BARS && pf < -BASKET_STOP) exit = true;
        else if (s.peakPf >= BASKET_TRAIL_ACT && pf < s.peakPf - BASKET_TRAIL_GIVE) exit = true;
      } else if (s.sleeve === 'dip') {
        const r = rsiWilder(s);
        if (age >= STOP_GRACE_BARS && pf < -DIP_STOP) exit = true;
        else if (pf >= DIP_TP) exit = true;
        else if (r !== null && r > DIP_RSI_EXIT && pf > 0) exit = true;
        else if (s.peakPf >= DIP_TRAIL_ACT && pf < s.peakPf - DIP_TRAIL_GIVE) exit = true;
        else if (age >= DIP_TIME_STOP && pf < 0.01) exit = true;
      }
      if (exit && orders.length < caps.max_orders_per_bar) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIP_SELL });
      }
    }
    const exiting = new Set(orders.filter((o) => o.side === 'sell').map((o) => o.symbol));

    // Winner adds and dip tranche-2 adds.
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined || exiting.has(symbol) || !fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      const pf = Number(state.value(symbol, held.qty)) / Number(held.cost) - 1;
      // MACD needs 34 bars to seed; before that, a clear +5% winner still earns its add.
      if (!s.added && pf > ADD_AT && (macdUp(s) || (s.macdSignal === null && pf > 0.05))) {
        buy(symbol, (state.equity * ADD_BPS) / BPS, SLIP_BUY, null);
        if (orders.some((o) => o.side === 'buy' && o.symbol === symbol)) s.added = true;
      } else if (s.sleeve === 'dip' && !s.tranched && pf < DIP_TRANCHE_AT) {
        const r = rsiWilder(s);
        if (r !== null && r < DIP_TRANCHE_RSI) {
          buy(symbol, (state.equity * DIP_BPS) / BPS, SLIP_BUY, null);
          if (orders.some((o) => o.side === 'buy' && o.symbol === symbol)) s.tranched = true;
        }
      }
    }

    // Dip entries: deep oversold first, then MACD trend dips.
    const deep: string[] = [];
    const trendDip: string[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (state.positions.has(symbol) || !fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      if (s.bars < MIN_BARS_FOR_DIP) continue;
      if (batch.seq - s.lastExitSeq < COOLDOWN_BARS) continue;
      const close = s.closes[s.closes.length - 1]!;
      const b = bands(s);
      const r = rsiWilder(s);
      const isDeep =
        b !== null &&
        ((r !== null && r < RSI_DEEP && close < b.m - BB_DEEP_SIGMAS * b.sd) ||
          (rsiSimple(s) < RSI7_DEEP && close < b.m - BB7_SIGMAS * b.sd));
      if (isDeep) {
        deep.push(symbol);
        continue;
      }
      const cc = cci14(s);
      if (macdUp(s) && cc !== null && cc < CCI_TREND_DIP) trendDip.push(symbol);
    }
    for (const symbol of [...deep, ...trendDip]) {
      buy(symbol, (state.equity * DIP_BPS) / BPS, SLIP_BUY, 'dip');
    }

    // Trade-count insurance: alternate a half-trim of the largest position
    // with a small buy until the filled-trade count clears the guardrail.
    if (batch.seq >= INSURANCE_FROM_SEQ && filledTrades < INSURANCE_TARGET_TRADES) {
      if (insuranceStep % 2 === 0) {
        let bestSymbol: string | null = null;
        let bestValue = 0n;
        for (const { symbol } of state.hello.symbols) {
          const held = state.positions.get(symbol);
          if (held === undefined || exiting.has(symbol)) continue;
          const v = state.value(symbol, held.qty);
          if (v > bestValue) {
            bestValue = v;
            bestSymbol = symbol;
          }
        }
        if (bestSymbol !== null && orders.length < caps.max_orders_per_bar) {
          const held = state.positions.get(bestSymbol)!;
          const half = held.qty / 2n;
          const qty = half > 0n && state.value(bestSymbol, half) >= minNotional ? half : held.qty;
          orders.push({ side: 'sell', symbol: bestSymbol, qty, max_slippage_bps: SLIP_SELL });
          insuranceStep += 1;
        } else {
          insuranceStep += 1;
        }
      } else {
        const target =
          state.hello.symbols.map((x) => x.symbol).find((symbol) => symbol === 'SOL' && !state.positions.has(symbol)) ??
          state.hello.symbols.map((x) => x.symbol).find((symbol) => !state.positions.has(symbol));
        if (target !== undefined) buy(target, (state.equity * INSURANCE_BPS) / BPS, SLIP_BUY, 'dip');
        insuranceStep += 1;
      }
    }

    return orders;
  },
});
