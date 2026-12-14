// Second-Wave Confirmation Scalper — pump.fun paper sprint (6h replay, 10 SOL paper).
//
// Idea: most fresh pump.fun curves die; the ones worth a 6-hour sprint trade are those
// already showing a *second wave* of broad buying after the first spike. We only enter
// when three independent signals agree at the same moment:
//   1. Momentum: price up a moderate amount over ~140 slots, still near its window high
//      (continuation, not a blow-off top and not a dead bounce).
//   2. Flow: buys dominate recent volume and net SOL flow is clearly positive.
//   3. Breadth: many distinct buyers and no single wallet dominating the buy volume
//      (filters wash trading / one dev wallet painting the tape).
// Stake is tiered by signal strength and capped well under the harness order-size cap.
// Exits are fast: take-profit, stop-loss, a trailing stop once a trade has run, a
// flow-reversal exit, and hard time stops, so capital recycles into fresh coins and
// the distinct-mint guardrail is met by turnover rather than by holding losers.
// Entry thresholds relax only if the distinct-mint pace falls behind schedule, and
// new entries stop late in the window so nothing is bought that cannot round-trip.
//
// Deterministic: no clock, no randomness, no environment reads. Time is measured from
// event timestamps inside the replay itself.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- entry parameters -------------------------------------------------------
const WINDOW_SLOTS = 400; // flow/breadth lookback (~160s)
const MOMENTUM_SLOTS = 140; // price-change lookback (~56s)
const MIN_REAL_SOL = 3; // curve must have real depth (also keeps us under order cap)
const MAX_REAL_SOL = 40; // avoid curves about to complete/migrate
const MAX_STAKE_SOL = 0.07;
const STAKE_CAP_OF_REAL = 0.0085; // harness cap is 1% of real reserve; stay under it
const MIN_STAKE_SOL = 0.02; // guardrail round-trip minimum is 0.01 SOL
const MAX_ENTRIES_PER_BATCH = 2;

// ---- exit parameters --------------------------------------------------------
const TAKE_PROFIT = 1.24; // mark/cost (cost includes buy fees; sell fee still to pay)
const STOP_LOSS = 0.925;
const TRAIL_ARM = 1.11; // trailing stop arms after +11% mark
const TRAIL_DROP = 0.07; // exit if mark falls 6.5pts below its peak
const SOFT_TIME_SLOTS = 1000; // ~400s: leave if it has not worked by then
const SOFT_TIME_MIN_RATIO = 1.04;
const HARD_TIME_SLOTS = 2200; // ~15min absolute cap on a sprint trade
const REENTRY_COOLDOWN_SLOTS = 700;

// ---- window pacing (6h sprint) ----------------------------------------------
const ENTRY_CUTOFF_H = 5.35; // no fresh entries after this (unless guardrail at risk)
const ENTRY_CUTOFF_H_LATE = 5.8;
const FLATTEN_H = 5.82; // sell everything ourselves before the harness flatten
const DISTINCT_TARGET = 32; // guardrail is 20; aim above it

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}
interface PriceSample {
  slot: number;
  price: number;
}
interface MintStat {
  trades: TapeTrade[];
  samples: PriceSample[];
  lastSlot: number;
}
interface HeldInfo {
  entrySlot: number;
  peakRatio: number;
}

const stats = new Map<string, MintStat>();
const held = new Map<string, HeldInfo>();
const buyFilled = new Set<string>();
const roundTripped = new Set<string>();
const entriesPerMint = new Map<string, number>();
const lastExitSlot = new Map<string, number>();
let firstTs: number | null = null;
let lastTs = 0;
let batchCount = 0;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function ingest(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    const ts = Number(e.timestamp);
    if (Number.isFinite(ts) && ts > 0) {
      if (firstTs === null) firstTs = ts;
      if (ts > lastTs) lastTs = ts;
    }
    if (e.event !== 'TradeEvent') continue;
    let st = stats.get(e.mint);
    if (!st) {
      st = { trades: [], samples: [], lastSlot: e.slot };
      stats.set(e.mint, st);
    }
    st.lastSlot = e.slot;
    st.trades.push({
      slot: e.slot,
      buy: e.is_buy,
      sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
      user: e.user,
    });
    const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    if (p > 0) st.samples.push({ slot: e.slot, price: p });
    // Trim to a little beyond the longest lookback.
    const floor = e.slot - WINDOW_SLOTS - 300;
    while (st.trades.length > 0 && st.trades[0].slot < floor) st.trades.shift();
    while (st.samples.length > 0 && st.samples[0].slot < floor) st.samples.shift();
    if (st.trades.length > 400) st.trades.splice(0, st.trades.length - 400);
    if (st.samples.length > 400) st.samples.splice(0, st.samples.length - 400);
    touched.add(e.mint);
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      buyFilled.add(f.mint);
      if (!held.has(f.mint)) held.set(f.mint, { entrySlot: f.slot, peakRatio: 1 });
    } else {
      if (buyFilled.has(f.mint)) roundTripped.add(f.mint);
      held.delete(f.mint);
      lastExitSlot.set(f.mint, f.slot);
    }
  }
  return touched;
}

function elapsedHours(): number {
  if (firstTs === null) return 0;
  return Math.max(0, (lastTs - firstTs) / 3600);
}

/** 0 = strict, 1/2 = progressively relaxed, driven by distinct-mint pace. */
function relaxLevel(): number {
  const h = elapsedHours();
  const expected = (DISTINCT_TARGET * Math.min(h, ENTRY_CUTOFF_H)) / ENTRY_CUTOFF_H;
  const behind = expected - roundTripped.size;
  if (h > 3.6 && roundTripped.size < 22) return 2;
  if (behind > 8) return 2;
  if (behind > 4) return 1;
  return 0;
}

interface Candidate {
  mint: string;
  score: number;
  stakeSol: number;
}

function evaluate(state: BotState, mint: string, relax: number, fillerAllowed: boolean): Candidate | null {
  const curve = state.curves.get(mint);
  const st = stats.get(mint);
  if (!curve || !st || curve.complete) return null;
  if (state.positions.has(mint)) return null;
  const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return null;

  const priorEntries = entriesPerMint.get(mint) ?? 0;
  if (priorEntries >= (relax >= 2 ? 2 : 1)) return null;
  const exited = lastExitSlot.get(mint);
  if (exited !== undefined && state.slot - exited < REENTRY_COOLDOWN_SLOTS) return null;

  const now = state.slot;
  const tape = st.trades.filter((t) => t.slot >= now - WINDOW_SLOTS);
  if (tape.length < 10) return null;
  let buyVol = 0;
  let sellVol = 0;
  let buyCount = 0;
  const buyerVol = new Map<string, number>();
  for (const t of tape) {
    if (t.buy) {
      buyVol += t.sol;
      buyCount += 1;
      buyerVol.set(t.user, (buyerVol.get(t.user) ?? 0) + t.sol);
    } else {
      sellVol += t.sol;
    }
  }
  const totalVol = buyVol + sellVol;
  if (totalVol <= 0) return null;
  const buyShare = buyVol / totalVol;
  const uniqueBuyers = buyerVol.size;
  let biggestBuyer = 0;
  for (const v of buyerVol.values()) if (v > biggestBuyer) biggestBuyer = v;
  const biggestShare = buyVol > 0 ? biggestBuyer / buyVol : 1;
  const netFlow = buyVol - sellVol;

  // Recent tape must not already be flipping to sellers.
  const recent = tape.filter((t) => t.slot >= now - 60);
  let recentBuy = 0;
  let recentSell = 0;
  for (const t of recent) {
    if (t.buy) recentBuy += t.sol;
    else recentSell += t.sol;
  }
  const recentSellShare =
    recentBuy + recentSell > 0 ? recentSell / (recentBuy + recentSell) : 0;

  // Momentum versus the sample nearest MOMENTUM_SLOTS ago.
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0 || st.samples.length < 6) return null;
  let ref: PriceSample | null = null;
  let refDist = Infinity;
  let windowHigh = 0;
  for (const s of st.samples) {
    if (s.slot >= now - WINDOW_SLOTS && s.price > windowHigh) windowHigh = s.price;
    const age = now - s.slot;
    if (age >= 50 && age <= 300) {
      const d = Math.abs(age - MOMENTUM_SLOTS);
      if (d < refDist) {
        refDist = d;
        ref = s;
      }
    }
  }
  if (!ref || windowHigh <= 0) return null;
  const momentum = price / ref.price - 1;
  const nearHigh = price / windowHigh;

  const minBuys = relax >= 2 ? 6 : relax === 1 ? 7 : 9;
  const minUnique = relax >= 2 ? 5 : relax === 1 ? 6 : 8;
  const minBuyShare = relax >= 2 ? 0.62 : relax === 1 ? 0.66 : 0.72;
  const minMomentum = relax >= 2 ? 0.04 : relax === 1 ? 0.06 : 0.08;
  const minNetFlow = relax >= 2 ? 0.35 : 0.7;

  if (biggestShare > 0.42) return null;
  if (recentSellShare > 0.45) return null;
  if (momentum > 0.32) return null;
  if (nearHigh < 0.97) return null;
  const strictPass =
    buyCount >= minBuys &&
    uniqueBuyers >= minUnique &&
    buyShare >= minBuyShare &&
    netFlow >= minNetFlow &&
    momentum >= minMomentum;
  // Filler tier: a merely-decent signal taken at minimum stake, only when the
  // distinct-mint pace is behind schedule. It buys guardrail headroom cheaply
  // instead of diluting the strict tier's stake or thresholds for every trade.
  const fillerPass =
    fillerAllowed &&
    buyCount >= 7 &&
    uniqueBuyers >= 5 &&
    buyShare >= 0.6 &&
    netFlow >= 0.5 &&
    momentum >= 0.035;
  if (!strictPass && !fillerPass) return null;

  const score =
    momentum * 2.2 +
    (buyShare - 0.5) * 1.4 +
    Math.min(uniqueBuyers, 16) * 0.012 +
    Math.min(netFlow, 6) * 0.02 -
    biggestShare * 0.25;

  let stake = !strictPass
    ? MIN_STAKE_SOL
    : score >= 0.42
      ? MAX_STAKE_SOL
      : score >= 0.3
        ? 0.05
        : 0.03;
  if (relax >= 2 && strictPass) stake *= 0.8;
  stake = Math.min(stake, realSol * STAKE_CAP_OF_REAL);
  if (stake < MIN_STAKE_SOL) return null;
  return { mint, score: strictPass ? score : score - 1, stakeSol: stake };
}

function exitOrders(state: BotState, pendingSell: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  const flatten = elapsedHours() >= FLATTEN_H;
  for (const [mint, pos] of state.positions) {
    if (pendingSell.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const info = held.get(mint) ?? { entrySlot: state.slot, peakRatio: 1 };
    held.set(mint, info);
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const markLamports = Number(pos.token_amount) * price;
    const cost = Number(pos.cost_lamports);
    const ratio = cost > 0 ? markLamports / cost : 1;
    if (ratio > info.peakRatio) info.peakRatio = ratio;
    const heldSlots = state.slot - info.entrySlot;

    // Flow reversal on the held coin: sellers taking over the recent tape.
    let reversal = false;
    const st = stats.get(mint);
    if (st && heldSlots > 150) {
      let b = 0;
      let s = 0;
      for (const t of st.trades) {
        if (t.slot < state.slot - 120) continue;
        if (t.buy) b += t.sol;
        else s += t.sol;
      }
      if (b + s > 0.3 && s / (b + s) >= 0.62 && ratio < 1.02) reversal = true;
    }

    const takeProfit = ratio >= TAKE_PROFIT;
    const stopLoss = ratio <= STOP_LOSS;
    const trailing = info.peakRatio >= TRAIL_ARM && ratio <= info.peakRatio - TRAIL_DROP;
    const softTime = heldSlots >= SOFT_TIME_SLOTS && ratio < SOFT_TIME_MIN_RATIO;
    const hardTime = heldSlots >= HARD_TIME_SLOTS;
    if (!(flatten || takeProfit || stopLoss || trailing || softTime || hardTime || reversal)) {
      continue;
    }
    orders.push({
      side: 'sell',
      mint,
      token_amount: pos.token_amount,
      // Exits that must fill get generous slippage; profit-taking can be pickier.
      max_slippage_bps: takeProfit && !flatten ? 900 : 1600,
    });
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    batchCount += 1;
    const touched = ingest(batch);

    if (batchCount % 500 === 0) {
      for (const [mint, st] of stats) {
        if (st.lastSlot < state.slot - 3000 && !state.positions.has(mint)) stats.delete(mint);
      }
    }

    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }

    const orders = exitOrders(state, pendingSell);

    const h = elapsedHours();
    const guardrailAtRisk = roundTripped.size < 20;
    const entriesOpen = h < ENTRY_CUTOFF_H || (guardrailAtRisk && h < ENTRY_CUTOFF_H_LATE);
    if (!entriesOpen) return orders;

    const maxPositions = state.hello.caps.max_open_positions;
    // Positions being sold this batch still count until the fill lands.
    let slotsFree = maxPositions - state.committedPositionCount();
    if (slotsFree <= 0) return orders;

    const relax = relaxLevel();
    const expectedPace =
      (DISTINCT_TARGET * Math.min(h, ENTRY_CUTOFF_H)) / ENTRY_CUTOFF_H;
    const fillerAllowed =
      expectedPace - roundTripped.size > 1.5 || (h > 3.5 && roundTripped.size < 24);
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (pendingBuy.has(mint)) continue;
      const c = evaluate(state, mint, relax, fillerAllowed);
      if (c) candidates.push(c);
    }
    candidates.sort((a, b) => b.score - a.score);

    const freeCashSol = Number(state.freeCashLamports()) / LAMPORTS;
    let spent = 0;
    let placed = 0;
    for (const c of candidates) {
      if (placed >= MAX_ENTRIES_PER_BATCH || slotsFree <= 0) break;
      if (spent + c.stakeSol > Math.min(freeCashSol, 1.5)) break;
      const lamports = BigInt(Math.floor(c.stakeSol * LAMPORTS));
      if (lamports < BigInt(MIN_STAKE_SOL * LAMPORTS)) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: lamports,
        max_slippage_bps: 900,
      });
      entriesPerMint.set(c.mint, (entriesPerMint.get(c.mint) ?? 0) + 1);
      spent += c.stakeSol;
      placed += 1;
      slotsFree -= 1;
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
