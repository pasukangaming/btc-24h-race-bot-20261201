// Trend Rider + Dip Scalp — a cbBTC 1-minute trading bot for make.fun bars-replay/v1.
//
// Reads NDJSON on stdin: one `hello`, then one `batch` per minute bar, then `done`.
// Answers every batch with exactly one `reply` echoing its seq, carrying buy/sell orders.
//
// Idea: BTC trends in multi-hour legs. Ride the trend (EMA 24 over EMA 144), buy the
// pullbacks inside an uptrend, and cut every leg with a trailing stop so a reversal
// never gives the gains back. Flat in a downtrend: cash earns nothing but loses nothing.
//
// Money math is BigInt (prices are integer strings at scale 5, USDC at scale 6, qty
// at scale 8). Indicators are plain floats — deterministic for identical inputs.
// No wall clock, no randomness, no network, no files: the same bars always produce
// the same orders, so the two graded runs match byte for byte.

import * as readline from "node:readline";

// ---- Tunables (tuned on the frozen dev window with the kit's grade-local) ----
const EMA_FAST = 24; // fast EMA span, in bars
const EMA_SLOW = 144; // slow EMA span, in bars
const DIP_BPS = 100; // pullback below the 30-bar high that triggers a dip buy
const TRAIL_BPS = 200; // trailing stop below the peak since entry
const HARD_STOP_BPS = 250; // hard stop below the entry price
const TAKE_PROFIT_BPS = 400; // bank half the position at this gain
const COOLDOWN_BARS = 20; // bars to wait after a sell before re-entering
const FLATTEN_BAR = 1430; // sell everything from this bar index on (window is 1440)
const MAX_SLIPPAGE_BPS = 150; // cap vs latest close; fills move ~15 bps, so this is slack
const SYMBOL = "CBBTC";
const PRICE_SCALE = 5; // 1 USD = 100000 price units
const QTY_SCALE = 8; // 1 BTC = 100000000 qty units
const QUOTE_SCALE = 6; // 1 USDC = 1000000 quote units

const BPS = 10000n;

// ---- Runtime state ----
let warmupBars = 0;
let barIndex = -1; // counts batches seen (0-based); warmup bars come first
let closes: number[] = []; // close prices as floats, in USD
let emaFast = 0;
let emaSlow = 0;
let prevEmaFast = 0;
let prevEmaSlow = 0;
let high30 = 0; // highest close of the last 30 bars
let entryPrice = 0; // USD price the current position was opened at (fill price)
let peakSinceEntry = 0; // highest close while the current position is open
let tookProfit = false; // whether the half take-profit already fired on this leg
let lastSellBar = -1000000;
let orderSeq = 0;

function ema(prev: number, price: number, span: number): number {
  const k = 2 / (span + 1);
  return price * k + prev * (1 - k);
}

function toUsd(raw: string): number {
  return Number(BigInt(raw)) / 10 ** PRICE_SCALE;
}

// Value of `qty` raw units at `priceRaw` raw units, in USDC raw units (scale 6).
function qtyValueQuoteUnits(qty: bigint, priceRaw: bigint): bigint {
  return (qty * priceRaw) / 10n ** BigInt(QTY_SCALE + PRICE_SCALE - QUOTE_SCALE);
}

function decide(batch: any): any[] {
  const bar = (batch.bars || []).find((b: any) => b.symbol === SYMBOL);
  if (!bar) return [];
  barIndex += 1;

  const close = toUsd(bar.c);
  const prevFast = emaFast;
  const prevSlow = emaSlow;
  if (closes.length === 0) {
    emaFast = close;
    emaSlow = close;
  } else {
    emaFast = ema(emaFast, close, EMA_FAST);
    emaSlow = ema(emaSlow, close, EMA_SLOW);
  }
  prevEmaFast = prevFast;
  prevEmaSlow = prevSlow;
  closes.push(close);
  if (closes.length > 200) closes.shift();

  // Rolling 30-bar high of closes (excluding the current bar, so a dip is real).
  const window = closes.slice(-31, -1);
  high30 = window.length > 0 ? Math.max(...window) : close;

  const account = batch.account || { cash_quote_units: "0", positions: [] };
  const cash = BigInt(account.cash_quote_units || "0");
  const position = (account.positions || []).find((p: any) => p.symbol === SYMBOL);
  const qty = position ? BigInt(position.qty) : 0n;
  const isLong = qty > 0n;

  // Learn the entry price from fills reported on this batch.
  for (const fill of batch.fills || []) {
    if (fill.symbol === SYMBOL && fill.status === "filled" && fill.side === "buy") {
      entryPrice = toUsd(fill.price);
      peakSinceEntry = Math.max(peakSinceEntry, entryPrice);
      tookProfit = false;
    }
  }

  // No trading during warmup: those orders are rejected anyway.
  if (barIndex < warmupBars) return [];

  const uptrend = emaFast > emaSlow;
  const crossedUp = prevEmaFast <= prevEmaSlow && emaFast > emaSlow;
  const crossedDown = prevEmaFast >= prevEmaSlow && emaFast < emaSlow;

  if (isLong) {
    if (close > peakSinceEntry) peakSinceEntry = close;
    const gainBps = entryPrice > 0 ? ((close - entryPrice) / entryPrice) * 10000 : 0;
    const dropFromPeakBps =
      peakSinceEntry > 0 ? ((peakSinceEntry - close) / peakSinceEntry) * 10000 : 0;

    // Bank half at the take-profit level, once per leg.
    if (!tookProfit && gainBps >= TAKE_PROFIT_BPS) {
      tookProfit = true;
      const half = qty / 2n;
      if (half > 0n && qtyValueQuoteUnits(half, BigInt(bar.c)) >= 1000000n) {
        return [sellOrder(half)];
      }
    }

    // Exits: trailing stop, hard stop, trend flip, end-of-window flatten.
    if (
      dropFromPeakBps >= TRAIL_BPS ||
      gainBps <= -HARD_STOP_BPS ||
      crossedDown ||
      barIndex >= FLATTEN_BAR
    ) {
      lastSellBar = barIndex;
      return [sellOrder(qty)];
    }
    return [];
  }

  // Flat: only enter after the cooldown, and never on the last bars.
  if (barIndex - lastSellBar < COOLDOWN_BARS) return [];
  if (barIndex >= FLATTEN_BAR) return [];
  if (cash < 1000000n) return []; // need at least 1 USDC to buy

  const dipBps = high30 > 0 ? ((high30 - close) / high30) * 10000 : 0;
  const trendEntry = crossedUp && uptrend;
  const dipEntry = uptrend && dipBps >= DIP_BPS;
  if (trendEntry || dipEntry) {
    return [buyOrder(cash)];
  }
  return [];
}

function buyOrder(notional: bigint): any {
  orderSeq += 1;
  return {
    side: "buy",
    client_id: `buy-${orderSeq}`,
    symbol: SYMBOL,
    notional_quote_units: notional.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function sellOrder(qty: bigint): any {
  orderSeq += 1;
  return {
    side: "sell",
    client_id: `sell-${orderSeq}`,
    symbol: SYMBOL,
    qty: qty.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  if (!line.trim()) return;
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    warmupBars = typeof msg.warmup_bars === "number" ? msg.warmup_bars : 0;
    return;
  }
  if (msg.type === "batch") {
    const orders = decide(msg);
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
    );
    return;
  }
  if (msg.type === "done") {
    process.exit(0);
  }
});
