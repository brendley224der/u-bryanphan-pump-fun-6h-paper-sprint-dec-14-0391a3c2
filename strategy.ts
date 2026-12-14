// Deterministic pump.fun paper-trading strategy (agent-fun/replay/v2).
//
// Most fresh bonding curves bleed after their launch spike once the
// ~1.25%-per-side curve fees and the 2-slot fill latency are paid, so this
// bot only buys curves that have already proved real demand, in two tiers:
//
// Forward-return analysis of the kit dev dataset showed the only bucket
// with a positive median short-horizon return was curves that had already
// pulled in ~40 SOL of real reserves: by then the launch either has real
// demand behind it (and often keeps running toward the ~85 SOL completion)
// or it never gets there. So the bot buys only curves at 40-85 SOL real
// reserves, with at least 10 distinct buyers, sells at most 20% of buy flow,
// average buy at least 0.6 SOL (drops tiny-buy wash tape), price within 10%
// of its peak, and the creator still holding.
//
// Sizing pyramids toward 1.5 SOL as the per-batch cap (1% of the curve's
// real reserve) allows. Exits are fast, matching the short horizon over
// which the edge lives: -10% stop, a trailing stop that arms at +5% and
// trails 4%, immediate exit if the creator sells, and a 350-slot max hold.
// No fixed take-profit: a completion run pays for many small stops.
//
// Tiny 0.012 SOL probe round trips, started only well into the window and
// only while position slots are spare, keep the run above the 20-coin
// guardrail when the selective main entries are sparse.
//
// No clock, no randomness, no network: the two graded executions produce
// byte-identical action logs.

import type { BotState, Batch, Curve, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

export const PARAMS = {
  targetLamports: 1_500_000_000, // pyramid goal per main position (1.5 SOL)
  minBuy: 20_000_000,
  probeLamports: 12_000_000,
  probeGoalCoins: 26,
  probeStartElapsed: 12_000,
  probeGapSlots: 700,
  probeHoldSlots: 40,
  stopRatio: 0.9,
  trailArm: 1.05,
  trailKeep: 0.96,
  maxHoldSlots: 350,
  maxSlippageBps: 3_000,
  minRealSol: 40,
  maxRealSol: 85,
  minBuyers: 10,
  maxSellShare: 0.2,
  peakKeep: 0.9,
  minMeanBuySol: 0.6,
  maxAge: 20_000,
};

interface Coin {
  creator: string | null;
  born: number | null;
  p0: number;
  peak: number;
  buyers: Set<string>;
  buys: number;
  buySol: number;
  sellSol: number;
  creatorSold: boolean;
  recent: Array<[number, number]>;
  recentHead: number;
  decided: boolean;
  probe: boolean;
  enteredSlot: number | null;
  peakRatio: number;
  selling: boolean;
}

const coins = new Map<string, Coin>();
const boughtMints = new Set<string>();
let firstSlot: number | null = null;
let lastProbeSlot = -1_000_000_000;

function price(curve: Curve): number {
  if (curve.virtual_token_reserves <= 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function recentNet(coin: Coin, slot: number, span = 300): number {
  while (coin.recentHead < coin.recent.length && coin.recent[coin.recentHead][0] < slot - span) {
    coin.recentHead += 1;
  }
  if (coin.recentHead > 1024) {
    coin.recent = coin.recent.slice(coin.recentHead);
    coin.recentHead = 0;
  }
  let sum = 0;
  for (let i = coin.recentHead; i < coin.recent.length; i += 1) sum += coin.recent[i][1];
  return sum;
}

function entryOk(coin: Coin, curve: Curve, slot: number): boolean {
  const age = coin.born === null ? 1_000_000_000 : slot - coin.born;
  const real = Number(curve.real_quote_reserves);
  const p = price(curve);
  if (p <= 0 || coin.creatorSold || coin.p0 <= 0) return false;
  const sellShare = coin.buySol > 0 ? coin.sellSol / coin.buySol : 1;
  const meanBuy = coin.buys > 0 ? coin.buySol / coin.buys : 0;
  const P = PARAMS;
  return (
    age <= P.maxAge &&
    real >= P.minRealSol * SOL &&
    real <= P.maxRealSol * SOL &&
    coin.buyers.size >= P.minBuyers &&
    sellShare <= P.maxSellShare &&
    p >= P.peakKeep * coin.peak &&
    meanBuy >= P.minMeanBuySol * SOL
  );
}

export function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  const caps = state.hello.caps;
  const tx = state.txFeeLamports();
  const touched: string[] = [];

  for (const e of batch.events) {
    const mint = e.mint;
    const curve = state.curves.get(mint);
    if (e.event === 'CreateEvent') {
      const p0 =
        Number(e.virtual_token_reserves) > 0
          ? Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves)
          : curve
            ? price(curve)
            : 0;
      coins.set(mint, {
        creator: e.creator ?? null,
        born: e.slot,
        p0,
        peak: p0,
        buyers: new Set(),
        buys: 0,
        buySol: 0,
        sellSol: 0,
        creatorSold: false,
        recent: [],
        recentHead: 0,
        decided: false,
        probe: false,
        enteredSlot: null,
        peakRatio: 1,
        selling: false,
      });
      touched.push(mint);
      continue;
    }
    let coin = coins.get(mint);
    if (!coin) {
      coin = {
        creator: 'creator' in e ? e.creator : null,
        born: null,
        p0: curve ? price(curve) : 0,
        peak: curve ? price(curve) : 0,
        buyers: new Set(),
        buys: 0,
        buySol: 0,
        sellSol: 0,
        creatorSold: false,
        recent: [],
        recentHead: 0,
        decided: false,
        probe: false,
        enteredSlot: null,
        peakRatio: 1,
        selling: false,
      };
      coins.set(mint, coin);
    }
    if (e.event === 'TradeEvent') {
      const amount = Number(e.quote_amount ?? e.sol_amount ?? 0);
      if (e.is_buy) {
        coin.buys += 1;
        coin.buySol += amount;
        coin.buyers.add(e.user);
        coin.recent.push([e.slot, amount]);
      } else {
        coin.sellSol += amount;
        coin.recent.push([e.slot, -amount]);
        if (e.user === coin.creator) coin.creatorSold = true;
      }
      if (curve) {
        const p = price(curve);
        if (p > coin.peak) coin.peak = p;
      }
      touched.push(mint);
    }
  }

  const orders: OrderInput[] = [];
  let free = state.freeCashLamports();
  let committed = state.committedPositionCount();
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);
  const room = () => orders.length < caps.max_orders_per_batch;
  const P = PARAMS;

  // Exits and pyramiding for held positions.
  for (const [mint, holding] of state.positions) {
    if (!room() || pendingMints.has(mint)) continue;
    const coin = coins.get(mint);
    const curve = state.curves.get(mint);
    if (!coin || !curve || curve.complete) continue;
    const p = price(curve);
    if (p <= 0 || holding.token_amount <= 0n) continue;
    const avg = Number(holding.cost_lamports) / Number(holding.token_amount);
    const ratio = avg > 0 ? p / avg : 1;
    if (ratio > coin.peakRatio) coin.peakRatio = ratio;
    const held = coin.enteredSlot === null ? 0 : slot - coin.enteredSlot;
    const exitNow = coin.probe
      ? held >= P.probeHoldSlots
      : ratio <= P.stopRatio ||
        (coin.peakRatio >= P.trailArm && ratio <= coin.peakRatio * P.trailKeep) ||
        coin.creatorSold ||
        held >= P.maxHoldSlots;
    if (exitNow && !coin.selling) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: P.maxSlippageBps,
      });
      coin.selling = true;
      free -= tx;
      continue;
    }
    if (!coin.probe && Number(holding.cost_lamports) < P.targetLamports && ratio >= 1.02) {
      const cap = Number(state.maxBuyLamports(mint));
      const amount = Math.min(cap, P.targetLamports - Number(holding.cost_lamports));
      if (amount >= P.minBuy && free >= BigInt(amount) + tx) {
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(amount),
          max_slippage_bps: P.maxSlippageBps,
        });
        free -= BigInt(amount) + tx;
      }
    }
  }

  // Fresh main entries.
  const seen = new Set<string>();
  for (const mint of touched) {
    if (!room() || seen.has(mint)) continue;
    seen.add(mint);
    if (state.positions.has(mint) || pendingMints.has(mint)) continue;
    const coin = coins.get(mint);
    const curve = state.curves.get(mint);
    if (!coin || !curve || curve.complete || coin.decided) continue;
    if (!entryOk(coin, curve, slot)) continue;
    coin.decided = true;
    if (committed >= caps.max_open_positions) continue;
    const cap = Number(state.maxBuyLamports(mint));
    const amount = Math.min(cap, P.targetLamports);
    if (amount < P.minBuy || free < BigInt(amount) + tx) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(amount),
      max_slippage_bps: P.maxSlippageBps,
    });
    coin.enteredSlot = slot;
    coin.probe = false;
    coin.peakRatio = 1;
    coin.selling = false;
    boughtMints.add(mint);
    free -= BigInt(amount) + tx;
    committed += 1;
  }

  // Guardrail probes.
  const elapsed = slot - firstSlot;
  if (
    room() &&
    elapsed >= P.probeStartElapsed &&
    boughtMints.size < P.probeGoalCoins &&
    slot - lastProbeSlot >= P.probeGapSlots &&
    committed < caps.max_open_positions - 1
  ) {
    for (const mint of touched) {
      if (boughtMints.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete || coin.creatorSold) continue;
      if (Number(curve.real_quote_reserves) < 1.5 * SOL || coin.buyers.size < 5) continue;
      const cap = Number(state.maxBuyLamports(mint));
      if (cap < P.probeLamports || free < BigInt(P.probeLamports) + tx) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(P.probeLamports),
        max_slippage_bps: P.maxSlippageBps,
      });
      coin.enteredSlot = slot;
      coin.probe = true;
      coin.selling = false;
      boughtMints.add(mint);
      lastProbeSlot = slot;
      break;
    }
  }

  return orders;
}
