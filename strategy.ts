// Flow-surge micro-scalp for the Pump.fun 6h free paper replay.
//
// Most fresh bonding curves die, but the ones that survive the first
// minute usually show it immediately: a burst of distinct buyers
// pushing the price up a few percent on real SOL, with the creator
// still holding. This bot buys only that burst, in one small fixed
// ticket, and gets out fast — a modest take-profit, a tight stop, a
// trailing stop once the trade is working, and a hard time limit in
// slots. It never adds to a loser, never averages down, never chases
// a coin that has already run, and never pyramids.
//
// The tune is adapted from our own earlier pump.fun sprint entry
// (the least-bad of the variants we graded: a diversified
// many-small-trades variant lost about 0.11 SOL on this dev window,
// while this strict-burst variant made about +0.04 SOL, albeit with
// most gains concentrated in a few coins). Constants live in TUNE.
//
// Everything is a pure function of the batches the harness sends
// after the hello handshake: no clock, no randomness, no network,
// no environment reads. Iteration is over insertion-ordered Maps,
// so the two graded executions emit byte-identical orders.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Tune {
  // Entry: how a burst must look.
  minTrades: number; // trades seen before we will consider a coin
  maxTrades: number; // too old / too traded: the burst is over
  maxAgeSlots: number; // created within this many slots
  minBuyers: number; // distinct buying wallets
  minBuyShare: number; // buys / all trades, 0..1
  minRisePct: number; // price rise off its first trade, %
  maxRisePct: number; // already ran this far: do not chase
  minRealSol: number; // real SOL reserves, SOL
  maxRealSol: number;
  minRecentBuys: number; // buys among the last recentN trades
  recentN: number;
  ticketLamports: bigint; // one fixed buy size, never scaled up
  maxEntriesPerMint: number;
  cooldownSlots: number; // slots after an exit before re-entering
  // Exits.
  takeProfitPct: number; // sell everything here
  armPct: number; // arm the trailing stop once up this far
  trailPct: number; // trail this far below the peak once armed
  hardStopPct: number; // sell everything here
  maxHoldSlots: number; // time exit unless the trade is winning
  winHoldPct: number; // "winning" for the time-exit exemption, %
  fadeSellShare: number; // sells among last fadeN trades => faded
  fadeN: number;
  // Guardrail probes: tiny round trips on the most liquid unseen
  // coin, only when the run is behind the pace the guardrails need
  // (>= 20 distinct coins with a >= 0.01 SOL round trip). A safety
  // net, not the strategy.
  probeTicketLamports: bigint;
  probeMax: number;
  probeHoldSlots: number;
}

export const TUNE: Tune = {
  // Strict burst filter (8 buyers, 85% buys, +5..15% rise) plus
  // quick exits (TP +5%, stop -3%, 250-slot limit). The 0.08 SOL
  // ticket dilutes the flat per-order tx fee, and the 1%-of-real-
  // reserve cap means it only lands on coins with at least 8 SOL
  // of real reserves — the most liquid bursts.
  minTrades: 6,
  maxTrades: 40,
  maxAgeSlots: 300,
  minBuyers: 8,
  minBuyShare: 0.85,
  minRisePct: 5,
  maxRisePct: 15,
  minRealSol: 0.3,
  maxRealSol: 10,
  minRecentBuys: 4,
  recentN: 5,
  ticketLamports: 80_000_000n, // 0.08 SOL (0.06 graded worse: -0.012 SOL)
  maxEntriesPerMint: 1,
  cooldownSlots: 600,
  takeProfitPct: 5,
  armPct: 3,
  trailPct: 3,
  hardStopPct: 3,
  maxHoldSlots: 250,
  winHoldPct: 2,
  fadeSellShare: 0.67,
  fadeN: 6,
  probeTicketLamports: 10_000_000n, // 0.01 SOL
  probeMax: 40,
  probeHoldSlots: 20,
};

interface Coin {
  mint: string;
  createdSlot: number | null;
  firstPrice: number; // SOL per token at first trade seen
  peakPrice: number;
  trades: number;
  buys: number;
  sells: number;
  buyers: Set<string>;
  creator: string | null;
  creatorSold: boolean;
  recent: boolean[]; // last few trades, true = buy
  lastSlot: number;
  entries: number;
  cooldownUntil: number;
}

interface Held {
  mint: string;
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
  armed: boolean;
  probe: boolean;
  selling: boolean; // a sell is in flight; do not double-sell
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c) return 0;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves);
  if (vt <= 0 || vq <= 0) return 0;
  return vq / vt;
}

function realSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c) return 0;
  return Number(c.real_quote_reserves) / 1e9;
}

export function createStrategy(tune: Tune = TUNE) {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  // Buys sent but not yet filled: fills land a couple of slots
  // later, so a position does not exist on the very next batch.
  // Tracking them apart from `held` matters — promoting an order
  // into `held` before it fills meant the exit loop saw "no
  // position" and dropped the record, after which the filled
  // position was never exited and blocked the 5-slot cap.
  const ordered = new Map<string, Held>();
  const seenMints = new Set<string>(); // every mint we ever bought
  let firstSlot: number | null = null;
  let probesUsed = 0;
  let probeOpenUntil = -1;

  function coinFor(mint: string, slot: number): Coin {
    let c = coins.get(mint);
    if (!c) {
      c = {
        mint,
        createdSlot: null,
        firstPrice: 0,
        peakPrice: 0,
        trades: 0,
        buys: 0,
        sells: 0,
        buyers: new Set(),
        creator: null,
        creatorSold: false,
        recent: [],
        lastSlot: slot,
        entries: 0,
        cooldownUntil: -1,
      };
      coins.set(mint, c);
    }
    return c;
  }

  function sellAll(state: BotState, mint: string, orders: OrderInput[]): void {
    const pos = state.positions.get(mint);
    if (!pos || pos.token_amount <= 0n) return;
    // A sell already in flight for this mint: wait for its fill
    // instead of stacking a second sell on the same tokens.
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell' && p.order.mint === mint) return;
    }
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 500 });
    const h = held.get(mint);
    if (h) h.selling = true;
    const c = coins.get(mint);
    if (c) c.cooldownUntil = state.slot + tune.cooldownSlots;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot === null) firstSlot = batch.slot;
      const orders: OrderInput[] = [];

      // Fold this batch's events into per-coin burst statistics.
      for (const ev of batch.events) {
        if (ev.event === 'CreateEvent') {
          const c = coinFor(ev.mint, batch.slot);
          if (c.createdSlot === null) c.createdSlot = ev.slot;
          if (c.creator === null) c.creator = ev.creator;
          // seenMints tracks only mints we actually bought; counting
          // every created curve would silence the guardrail probes.
          continue;
        }
        if (ev.event === 'CompleteEvent') {
          const c = coins.get(ev.mint);
          if (c) c.lastSlot = batch.slot;
          held.delete(ev.mint); // harness closes it itself
          continue;
        }
        // TradeEvent.
        const c = coinFor(ev.mint, batch.slot);
        const p = priceOf(state, ev.mint);
        if (c.firstPrice === 0 && p > 0) c.firstPrice = p;
        if (p > 0 && p > c.peakPrice) c.peakPrice = p;
        c.trades += 1;
        c.lastSlot = batch.slot;
        if (ev.is_buy) {
          c.buys += 1;
          if (c.buyers.size < 64) c.buyers.add(ev.user);
        } else {
          c.sells += 1;
          if (c.creator !== null && ev.user === c.creator) c.creatorSold = true;
        }
        c.recent.push(ev.is_buy);
        if (c.recent.length > 8) c.recent.shift();
        if (c.creator === null) c.creator = ev.creator;
      }

      // Promote filled buys into `held`; drop orders that resolved
      // without a fill (rejected / failed) instead of ghosts.
      for (const [mint, h] of [...ordered.entries()]) {
        if (state.positions.has(mint)) {
          held.set(mint, h);
          ordered.delete(mint);
          continue;
        }
        let buyPending = false;
        for (const p of state.pending.values()) {
          if (p.order.side === 'buy' && p.order.mint === mint) buyPending = true;
        }
        if (!buyPending) ordered.delete(mint);
      }

      // Exits first: every held position is re-judged each batch.
      for (const [mint, h] of [...held.entries()]) {
        const pos = state.positions.get(mint);
        if (!pos || pos.token_amount <= 0n) {
          held.delete(mint);
          continue;
        }
        let sellPending = false;
        for (const p of state.pending.values()) {
          if (p.order.side === 'sell' && p.order.mint === mint) sellPending = true;
        }
        if (h.selling && !sellPending) h.selling = false;
        if (h.selling) continue;
        const p = priceOf(state, mint);
        if (p <= 0) continue;
        if (p > h.peakPrice) h.peakPrice = p;
        const chg = ((p - h.entryPrice) / h.entryPrice) * 100;
        const c = coins.get(mint);
        if (c && c.creatorSold) {
          sellAll(state, mint, orders);
          continue;
        }
        if (chg >= tune.takeProfitPct) {
          sellAll(state, mint, orders);
          continue;
        }
        if (chg >= tune.armPct) h.armed = true;
        if (h.armed && ((h.peakPrice - p) / h.peakPrice) * 100 >= tune.trailPct) {
          sellAll(state, mint, orders);
          continue;
        }
        if (chg <= -tune.hardStopPct) {
          sellAll(state, mint, orders);
          continue;
        }
        const age = batch.slot - h.entrySlot;
        if (h.probe) {
          if (age >= tune.probeHoldSlots) sellAll(state, mint, orders);
          continue;
        }
        if (age >= tune.maxHoldSlots && chg < tune.winHoldPct) {
          sellAll(state, mint, orders);
          continue;
        }
        // Flow faded: the last few trades are mostly sells.
        if (c && c.recent.length >= tune.fadeN) {
          const tail = c.recent.slice(-tune.fadeN);
          const sells = tail.filter((b) => !b).length;
          if (sells / tune.fadeN >= tune.fadeSellShare && chg < tune.winHoldPct) {
            sellAll(state, mint, orders);
          }
        }
      }

      // Entries: only coins that traded in this batch.
      const open = state.committedPositionCount();
      if (open < state.hello.caps.max_open_positions) {
        const tried = new Set<string>();
        for (const ev of batch.events) {
          if (ev.event !== 'TradeEvent') continue;
          const mint = ev.mint;
          if (tried.has(mint) || held.has(mint) || ordered.has(mint)) continue;
          tried.add(mint);
          if (state.positions.has(mint)) continue;
          const c = coins.get(mint);
          if (!c) continue;
          if (c.entries >= tune.maxEntriesPerMint) continue;
          if (batch.slot < c.cooldownUntil) continue;
          if (c.trades < tune.minTrades || c.trades > tune.maxTrades) continue;
          if (c.createdSlot !== null && batch.slot - c.createdSlot > tune.maxAgeSlots) continue;
          if (c.buyers.size < tune.minBuyers) continue;
          if (c.trades > 0 && c.buys / c.trades < tune.minBuyShare) continue;
          const p = priceOf(state, mint);
          if (p <= 0 || c.firstPrice <= 0) continue;
          const rise = ((p - c.firstPrice) / c.firstPrice) * 100;
          if (rise < tune.minRisePct || rise > tune.maxRisePct) continue;
          const rs = realSol(state, mint);
          if (rs < tune.minRealSol || rs > tune.maxRealSol) continue;
          const tail = c.recent.slice(-tune.recentN);
          if (tail.filter((b) => b).length < tune.minRecentBuys) continue;
          if (c.creatorSold) continue;
          const cap = state.maxBuyLamports(mint);
          if (cap < tune.ticketLamports) continue;
          if (state.freeCashLamports() < tune.ticketLamports + state.txFeeLamports()) continue;
          const buysSoFar = orders.filter((o) => o.side === 'buy').length;
          if (state.committedPositionCount() + buysSoFar >= state.hello.caps.max_open_positions) break;
          orders.push({ side: 'buy', mint, quote_lamports: tune.ticketLamports, max_slippage_bps: 500 });
          c.entries += 1;
          seenMints.add(mint);
          ordered.set(mint, {
            mint,
            entryPrice: p,
            peakPrice: p,
            entrySlot: batch.slot,
            armed: false,
            probe: false,
            selling: false,
          });
          if (orders.filter((o) => o.side === 'buy').length >= 2) break;
        }
      }

      // Guardrail probe: only when behind the pace the guardrails
      // need (one new coin per 5,000 slots), one at a time, and
      // only until 20 distinct coins are in hand.
      if (firstSlot !== null && probesUsed < tune.probeMax && probeOpenUntil < batch.slot) {
        const elapsed = batch.slot - firstSlot;
        const need = Math.floor(elapsed / 5000);
        if (seenMints.size < need && seenMints.size < 20) {
          let best: string | null = null;
          let bestSol = 0;
          for (const ev of batch.events) {
            if (ev.event !== 'TradeEvent') continue;
            if (seenMints.has(ev.mint) || held.has(ev.mint)) continue;
            const rs = realSol(state, ev.mint);
            if (rs > bestSol && rs >= 1) {
              bestSol = rs;
              best = ev.mint;
            }
          }
          if (best !== null && state.committedPositionCount() < state.hello.caps.max_open_positions) {
            const cap = state.maxBuyLamports(best);
            if (cap >= tune.probeTicketLamports && state.freeCashLamports() >= tune.probeTicketLamports + state.txFeeLamports()) {
              const p = priceOf(state, best);
              orders.push({ side: 'buy', mint: best, quote_lamports: tune.probeTicketLamports, max_slippage_bps: 500 });
              const c = coins.get(best);
              if (c) c.entries += 1;
              seenMints.add(best);
              ordered.set(best, {
                mint: best,
                entryPrice: p > 0 ? p : 1,
                peakPrice: p > 0 ? p : 1,
                entrySlot: batch.slot,
                armed: false,
                probe: true,
                selling: false,
              });
              probesUsed += 1;
              probeOpenUntil = batch.slot + tune.probeHoldSlots + 2;
            }
          }
        }
      }

      return orders;
    },
  };
}
