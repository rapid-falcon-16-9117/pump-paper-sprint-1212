// Second-chance dip rider for pump.fun bonding curves.
//
// Most fresh curves die; the ones that ran hard and then gave back a third of
// the move sometimes run again. This bot only buys that second chance: a coin
// must have climbed well above its launch price, pulled back 30-45% from its
// peak, and then bounced at least 32% off the trough, with buyers dominating
// the recent prints, before we
// touch it. Buying the bounce instead of the knife, and never chasing a coin
// still near its peak, is the whole edge; everything else is risk plumbing.
//
// Plumbing that matters here:
//  - The order cap is 1% of a coin's real SOL reserve, so position size is
//    whatever the curve lets us take, up to a per-coin ceiling.
//  - At most five positions can be open, and the guardrail wants round trips
//    on at least 20 distinct coins inside a six-hour window. If the distinct
//    count falls behind the pace that bar implies, entry gates relax in tiers
//    while size shrinks, so qualifying never forces a big bad trade.
//  - Exits are mechanical: a take-profit ladder, a trailing give-back exit
//    once a trade is working, a hard stop, and time/staleness stops so slots
//    in the five-position book keep turning over.
//  - If the book is underwater overall, size halves; deep underwater, only
//    tiny pacing trades are allowed. Finishing above cash beats swinging.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- strategy constants -----------------------------------------------------
const HORIZON_SLOTS = 54_000; // six hours at roughly 0.4s per slot
const QUALIFY_COINS = 20; // distinct round trips the guardrail asks for
const FULL_SIZE = 0.15 * SOL; // per-coin ceiling on a strict-signal buy
const MIN_CAP_STRICT = 0.02 * SOL; // smallest order cap worth a strict entry
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 2_500; // exits must fill; price is secondary
const HARD_STOP = 0.8; // mark value / cost at or below this: out
const TRAIL_ARM = 1.18; // once a trade is up this much, trail it
const TRAIL_GIVEBACK = 0.88; // ...and leave after a 12% fall from its peak
const TP_FIRST = 1.6; // sell half here
const TP_FINAL = 2.4; // sell the rest here
const MAX_HOLD_SLOTS = 4_500; // about half an hour, then recycle the slot
const SLOW_HOLD_SLOTS = 2_000; // sooner if the trade is going nowhere
const STALE_SLOTS = 3_000; // no prints for ~20 minutes: leave

interface Watch {
  launch: number; // price at first sight (launch price for created coins)
  peak: number;
  peakSlot: number;
  trough: number; // lowest price since the current peak
  last: number;
  prev: number;
  lastBuy: boolean;
  lastSlot: number;
  prints: number;
  recentBuys: boolean[]; // last dozen trade directions
}

interface Held {
  entrySlot: number;
  peakMark: number; // best mark/cost ratio seen
  tookHalf: boolean;
}

const watched = new Map<string, Watch>();
const held = new Map<string, Held>();
const everEntered = new Set<string>();
let firstSlot = -1;
let startCash = 0;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

await runBot({
  onHello(state) {
    startCash = Number(state.cash);
  },

  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const elapsed = batch.slot - firstSlot;
    const orders: OrderInput[] = [];
    const cap = state.hello.caps;

    // Fold fills into bookkeeping: note entries, forget finished positions.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && !held.has(f.mint)) {
        held.set(f.mint, { entrySlot: batch.slot, peakMark: 1, tookHalf: false });
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }
    const sellPending = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') sellPending.add(p.order.mint);
    }

    // Update the watchlist from this batch's prints.
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0 && !watched.has(e.mint)) {
          watched.set(e.mint, {
            launch: p, peak: p, peakSlot: e.slot, trough: p,
            last: p, prev: p, lastBuy: false, lastSlot: e.slot,
            prints: 0, recentBuys: [],
          });
        }
      } else if (e.event === 'TradeEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p <= 0) continue;
        let w = watched.get(e.mint);
        if (!w) {
          w = {
            launch: p, peak: p, peakSlot: e.slot, trough: p,
            last: p, prev: p, lastBuy: e.is_buy, lastSlot: e.slot,
            prints: 0, recentBuys: [],
          };
          watched.set(e.mint, w);
        }
        w.prev = w.last;
        w.last = p;
        w.lastBuy = e.is_buy;
        w.lastSlot = e.slot;
        w.prints += 1;
        w.recentBuys.push(e.is_buy);
        if (w.recentBuys.length > 12) w.recentBuys.shift();
        if (p >= w.peak) {
          w.peak = p;
          w.peakSlot = e.slot;
          w.trough = p;
        } else if (p < w.trough) {
          w.trough = p;
        }
        touched.add(e.mint);
      }
    }

    // ---- exits -------------------------------------------------------------
    let bookValue = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.virtual_token_reserves === 0n) continue;
      const mark = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      bookValue += mark * Number(pos.token_amount);
    }
    const bookRatio = startCash > 0 ? bookValue / startCash : 1;

    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap.max_orders_per_batch) break;
      if (sellPending.has(mint)) continue;
      const curve = state.curves.get(mint);
      const meta = held.get(mint);
      if (!curve || !meta || curve.complete) continue;
      const mark = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const cost = Number(pos.cost_lamports);
      if (mark <= 0 || cost <= 0) continue;
      const ratio = (mark * Number(pos.token_amount)) / cost;
      if (ratio > meta.peakMark) meta.peakMark = ratio;
      const age = batch.slot - meta.entrySlot;
      const w = watched.get(mint);
      const quietFor = w ? batch.slot - w.lastSlot : 0;

      let sellTokens: bigint | null = null;
      if (ratio <= HARD_STOP) sellTokens = pos.token_amount;
      else if (ratio >= TP_FINAL) sellTokens = pos.token_amount;
      else if (meta.peakMark >= TRAIL_ARM && ratio <= meta.peakMark * TRAIL_GIVEBACK) {
        sellTokens = pos.token_amount;
      } else if (age >= MAX_HOLD_SLOTS) sellTokens = pos.token_amount;
      else if (age >= SLOW_HOLD_SLOTS && ratio < 1.05) sellTokens = pos.token_amount;
      else if (quietFor >= STALE_SLOTS && age >= 600) sellTokens = pos.token_amount;
      else if (!meta.tookHalf && ratio >= TP_FIRST) {
        sellTokens = pos.token_amount / 2n;
        meta.tookHalf = true;
      }
      if (sellTokens !== null && sellTokens > 0n) {
        orders.push({
          side: 'sell', mint, token_amount: sellTokens,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        sellPending.add(mint);
      }
    }

    // ---- entries -------------------------------------------------------------
    // Pacing: how far behind the 20-coin bar are we, given elapsed time?
    const distinct = everEntered.size;
    const expected = QUALIFY_COINS * Math.min(1, elapsed / (HORIZON_SLOTS * 0.8));
    const lag = expected - distinct;
    let tier = 0;
    if (distinct < QUALIFY_COINS) {
      if (elapsed > HORIZON_SLOTS * 0.85 && distinct < QUALIFY_COINS - 2) tier = 3;
      else if (lag > 6 || (elapsed > HORIZON_SLOTS * 0.6 && distinct < 14)) tier = 2;
      else if (lag > 3 || (elapsed > HORIZON_SLOTS * 0.35 && distinct < 9)) tier = 1;
    }
    // Past the assumed horizon the window is longer than advertised: keep
    // trading the strict signal rather than sitting out the rest of it.
    const lateWindow = elapsed > HORIZON_SLOTS + 6_000;
    const endgame = !lateWindow && elapsed > HORIZON_SLOTS * 0.94 && distinct >= QUALIFY_COINS;

    // Gate sets per tier: [peak multiple, min pullback, max pullback,
    // min rebound, max rebound, min cap, size ceiling]
    const gates: Record<number, [number, number, number, number, number, number, number]> = {
      0: [2.2, 0.3, 0.48, 1.32, 1.8, MIN_CAP_STRICT, FULL_SIZE],
      1: [1.9, 0.25, 0.55, 1.15, 1.8, 0.015 * SOL, 0.1 * SOL],
      2: [1.6, 0.18, 0.65, 1.1, 2.0, 0.01 * SOL, 0.07 * SOL],
      3: [1.25, 0.1, 0.8, 1.04, 2.5, 0.01 * SOL, 0.05 * SOL],
    };
    const [peakMult, pullMin, pullMax, rebMin, rebMax, minCap, sizeCap] = gates[tier];

    let slotsFree = cap.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    // De-risk the whole book when it is underwater.
    let sizeScale = 1;
    if (bookRatio < 0.94) sizeScale = 0.5;
    if (bookRatio < 0.88 && tier === 0) sizeScale = 0;

    if (!endgame && sizeScale > 0) {
      // Best setups first: deepest confirmed bounce among touched coins.
      const candidates: { mint: string; score: number }[] = [];
      for (const mint of touched) {
        if (everEntered.has(mint) || state.positions.has(mint)) continue;
        const w = watched.get(mint);
        const curve = state.curves.get(mint);
        if (!w || !curve || curve.complete) continue;
        if (w.prints < (tier >= 2 ? 15 : 35)) continue;
        if (!w.lastBuy || w.last <= w.prev) continue; // bounce must print green
        if (w.peak < w.launch * peakMult) continue;
        const pullback = 1 - w.last / w.peak;
        if (pullback < pullMin || pullback > pullMax) continue;
        const rebound = w.trough > 0 ? w.last / w.trough : 0;
        if (rebound < rebMin || rebound > rebMax) continue;
        if (batch.slot - w.peakSlot < 120) continue; // peak too fresh to trust
        const buys = w.recentBuys.filter(Boolean).length;
        if (tier === 0 && buys < 9) continue;
        if (Number(state.maxBuyLamports(mint)) < minCap) continue;
        candidates.push({ mint, score: rebound * (1 + pullback) });
      }
      candidates.sort((a, b) => b.score - a.score);

      for (const c of candidates) {
        if (orders.length >= cap.max_orders_per_batch || slotsFree <= 0) break;
        const capLamports = state.maxBuyLamports(c.mint);
        let amount = BigInt(Math.floor(sizeCap * sizeScale));
        if (amount > capLamports) amount = capLamports;
        if (amount < BigInt(Math.floor(0.01 * SOL))) continue;
        if (free < amount + tx) continue;
        orders.push({
          side: 'buy', mint: c.mint, quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        everEntered.add(c.mint);
        free -= amount + tx;
        slotsFree -= 1;
      }
    }

    return orders;
  },
});
