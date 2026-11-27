// paper-snip: an early-phase sniping bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// Thesis. The replay charges a full fee stack on every round trip (curve fee on both sides plus a
// tx fee per order), so raw trade count is a tax. The only trades worth paying for are entries in
// the first handful of slots of a fresh curve, before the crowd arrives: the first buyer window on
// a SOL-quoted curve that is not being farmed by its own creator. Everything else we do is a
// cheap insurance trade to satisfy the run's minimum-coin bar.
//
// Two books:
//   - snipe book: buy `snipeStake` into a curve within `maxEntryAgeSlots` slots of its create, only
//     while at most `maxEntryBuyers` distinct wallets have bought it, only when the creator has not
//     already farmed the launch (`maxCreatorFirstBuy`), and only while the curve's real reserve
//     sits inside [minReserveSol, maxReserveSol]. Exits: a hold-time limit, a recent-net-flow stop
//     (flow over the trailing `flowSlots` slots below minus `exitFlowSol`), or curve completion.
//   - probe book: the run must round-trip at least 0.01 SOL on each of 20 coins. Once half of the
//     expected window has elapsed (`windowSeconds`, measured on block time) and the snipe book has
//     not reached `targetCoins` distinct coins, we send one `probeStake` buy into an untouched,
//     liquid curve and flatten it on the next batch. Probes are pure fee insurance and are capped.
//
// Determinism: the batch stream is the only input. No clock reads, no randomness, maps iterated in
// insertion order, orders decided in mint order.

import { runBot, BPS, LAMPORTS_PER_SOL, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

export interface Config {
  /** SOL spent on one snipe entry (curve fees included). */
  snipeStakeSol: number;
  /** SOL spent on one insurance probe. */
  probeStakeSol: number;
  /** Entry only within this many slots of the curve's create slot. */
  maxEntryAgeSlots: number;
  /** Entry only while this many distinct wallets have bought the curve at all. */
  maxEntryBuyers: number;
  /** Skip launches whose creator's own first buy exceeds this (bundled launches). */
  maxCreatorFirstBuyLamports: bigint;
  /** Real-reserve band an entry is allowed into. */
  minReserveSol: number;
  maxReserveSol: number;
  /** Flatten a position once it has been held this many slots. */
  maxHoldSlots: number;
  /** Trailing window (slots) for the net-flow stop. */
  flowSlots: number;
  /** Flatten when net SOL over the flow window falls below minus this. */
  exitFlowSol: number;
  /** Coin-count bar the probe book insures; the run's guardrail asks for 20. */
  targetCoins: number;
  /** Block-time seconds of the graded window; probes start at its halfway point. */
  windowSeconds: number;
  /** Most new entries decided on one batch. */
  newEntriesPerBatch: number;
  /** Slippage tolerance on buys (bps); sells always go out uncapped. */
  buySlippageBps: number;
  /** A curve must hold at least this much real SOL to take a probe. */
  probeMinReserveSol: number;
}

export const CONFIG: Config = {
  snipeStakeSol: 0.02,
  probeStakeSol: 0.011,
  maxEntryAgeSlots: 5,
  maxEntryBuyers: 1,
  maxCreatorFirstBuyLamports: 0n,
  minReserveSol: 0.3,
  maxReserveSol: 3.0,
  maxHoldSlots: 30,
  flowSlots: 10,
  exitFlowSol: 1.0,
  targetCoins: 26,
  windowSeconds: 21_600,
  newEntriesPerBatch: 1,
  buySlippageBps: 10_000,
  probeMinReserveSol: 1.0,
};

const SOL = Number(LAMPORTS_PER_SOL);

/** What we remember about one curve. */
interface Chart {
  createdSlot: number | null;
  /** Distinct wallets that have bought it (trimmed once the curve is old news). */
  buyers: Set<Pubkey>;
  buyersSettled: boolean;
  /** The creator's own buy volume so far. */
  creatorBought: bigint;
  /** Trades inside the trailing flow window: [slot, isBuy, sol]. */
  flow: [number, boolean, bigint][];
  lastTradeSlot: number;
  /** Whether this run has sent any order on it. */
  worked: boolean;
  /** Whether a probe round trip has landed on it. */
  probed: boolean;
  /** Probe buy sent but not yet flattened. */
  probeOpen: boolean;
  /** Slot the snipe buy was decided on. */
  heldSince: number | null;
}

interface Book {
  charts: Map<Pubkey, Chart>;
  /** Coins this run has round-tripped (snipe fills or probe round trips). */
  workedCoins: Set<Pubkey>;
  /** Coins whose snipe buy has been sent (pending or filled). */
  entered: Set<Pubkey>;
  firstBlockTime: number | null;
  /** Slot of the first curve ever seen: the probe book's t0. */
  t0: number;
  probesSent: number;
}

const chartOf = (book: Book, mint: Pubkey): Chart => {
  let c = book.charts.get(mint);
  if (c === undefined) {
    c = {
      createdSlot: null,
      buyers: new Set(),
      buyersSettled: false,
      creatorBought: 0n,
      flow: [],
      lastTradeSlot: -1,
      worked: false,
      probed: false,
      probeOpen: false,
      heldSince: null,
    };
    book.charts.set(mint, c);
  }
  return c;
};

export function createBot(cfg: Config = CONFIG): Bot {
  const book: Book = {
    charts: new Map(),
    workedCoins: new Set(),
    entered: new Set(),
    firstBlockTime: null,
    t0: -1,
    probesSent: 0,
  };

  const snipeStake = BigInt(Math.round(cfg.snipeStakeSol * SOL));
  const probeStake = BigInt(Math.round(cfg.probeStakeSol * SOL));
  const minReserve = BigInt(Math.round(cfg.minReserveSol * SOL));
  const maxReserve = BigInt(Math.round(cfg.maxReserveSol * SOL));
  const exitFlow = BigInt(Math.round(cfg.exitFlowSol * SOL));
  const probeMinReserve = BigInt(Math.round(cfg.probeMinReserveSol * SOL));
  const sellSlippageBps = Number(BPS);
  const flowTrim = cfg.flowSlots + 2;
  /** Slots per second on Solana; probes start at half the nominal window. */
  const SLOTS_PER_SEC = 2.5;
  const probeStartSlots = Math.round((cfg.windowSeconds / 2) * SLOTS_PER_SEC);

  const netFlow = (chart: Chart, slot: number): bigint => {
    let net = 0n;
    for (const [s, isBuy, sol] of chart.flow) if (slot - s <= cfg.flowSlots) net += isBuy ? sol : -sol;
    return net;
  };

  const buyOrder = (state: BotState, mint: Pubkey, lamports: bigint): OrderInput => ({
    side: 'buy',
    client_id: state.clientId(),
    mint,
    quote_lamports: lamports,
    max_slippage_bps: cfg.buySlippageBps,
  });

  const sellOrder = (state: BotState, mint: Pubkey): OrderInput | null => {
    const pos = state.positions.get(mint);
    if (pos === undefined) return null;
    return {
      side: 'sell',
      client_id: state.clientId(),
      mint,
      token_amount: pos.token_amount,
      max_slippage_bps: sellSlippageBps,
    };
  };

  return {
    onHello(state) {
      void state;
    },

    onBatch(state, batch) {
      // ---- take the batch in ----------------------------------------------------------
      for (const ev of batch.events) {
        const chart = chartOf(book, ev.mint);
        if (ev.event === 'CreateEvent') {
          chart.createdSlot = ev.slot;
          if (book.t0 < 0) book.t0 = ev.slot;
          continue;
        }
        if (ev.event === 'TradeEvent') {
          if (book.firstBlockTime === null && ev.block_time !== null) book.firstBlockTime = ev.block_time;
          chart.lastTradeSlot = ev.slot;
          chart.flow.push([ev.slot, ev.is_buy, BigInt(ev.sol_amount)]);
          if (chart.flow.length > flowTrim * 8) {
            chart.flow = chart.flow.filter(([s]) => ev.slot - s <= flowTrim);
          }
          if (!chart.buyersSettled && ev.slot - (chart.createdSlot ?? ev.slot) <= cfg.maxEntryAgeSlots + 4) {
            chart.buyers.add(ev.user);
          } else {
            chart.buyersSettled = true;
            chart.buyers.clear();
          }
          if (ev.user === ev.creator) chart.creatorBought += BigInt(ev.sol_amount);
        }
      }

      const orders: OrderInput[] = [];
      const slot = state.slot;
      for (const f of batch.fills) {
        if (f.status === 'filled') {
          book.workedCoins.add(f.mint);
          const chart = book.charts.get(f.mint);
          if (chart !== undefined && f.side === 'sell') chart.probeOpen = false;
        }
      }

      // ---- exits first (they free position slots) -------------------------------------
      const held = [...state.positions.keys()];
      for (const mint of held) {
        const chart = book.charts.get(mint);
        const probeOpen = chart?.probeOpen === true;
        let flatten = probeOpen;
        if (!flatten && chart !== undefined) {
          if (chart.heldSince !== null && slot - chart.heldSince >= cfg.maxHoldSlots) flatten = true;
          else if (netFlow(chart, slot) < -exitFlow) flatten = true;
          else if (chart.createdSlot === null) flatten = slot - (chart.lastTradeSlot < 0 ? slot : chart.lastTradeSlot) > cfg.maxHoldSlots * 4;
        }
        // A curve we hold must still be on the tape; a silent one is dead weight.
        if (!flatten && chart !== undefined && chart.heldSince !== null && slot - chart.lastTradeSlot > cfg.maxHoldSlots) flatten = true;
        if (flatten) {
          const o = sellOrder(state, mint);
          if (o !== null) orders.push(o);
          if (probeOpen && chart) chart.probeOpen = false;
        }
      }

      // ---- snipe entries ---------------------------------------------------------------
      let newEntries = 0;
      if (state.committedPositionCount() < state.hello.caps.max_open_positions) {
        for (const [mint, curve] of state.curves) {
          if (newEntries >= cfg.newEntriesPerBatch) break;
          if (book.entered.has(mint) || book.workedCoins.has(mint)) continue;
          const chart = book.charts.get(mint);
          if (chart === undefined || chart.createdSlot === null || chart.worked) continue;
          const age = slot - chart.createdSlot;
          if (age < 0 || age > cfg.maxEntryAgeSlots) continue;
          if (chart.creatorBought > cfg.maxCreatorFirstBuyLamports) continue;
          if (!chart.buyersSettled && chart.buyers.size > cfg.maxEntryBuyers) continue;
          if (curve.real_quote_reserves < minReserve || curve.real_quote_reserves > maxReserve) continue;
          if (state.maxBuyLamports(mint) < snipeStake) continue;
          if (state.freeCashLamports() < snipeStake + state.txFeeLamports() * 2n) continue;
          orders.push(buyOrder(state, mint, snipeStake));
          chart.worked = true;
          chart.heldSince = slot;
          book.entered.add(mint);
          newEntries++;
          if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
        }
      }

      // ---- probe book (guardrail insurance) --------------------------------------------
      // The graded window's length is not announced, so pace probes two ways: on block time
      // when it is stamped, and on slot distance from the first curve we ever saw.
      const byBlock =
        book.firstBlockTime !== null ? latestBlockTime(batch) - book.firstBlockTime >= (cfg.windowSeconds * 1_000_000) / 2 : false;
      const bySlots = book.t0 >= 0 && slot - book.t0 >= probeStartSlots;
      const elapsedOk = byBlock || bySlots;
      if (elapsedOk && book.workedCoins.size < cfg.targetCoins && book.probesSent < cfg.targetCoins * 2) {
        for (const [mint, curve] of state.curves) {
          if (book.workedCoins.size >= cfg.targetCoins) break;
          const chart = book.charts.get(mint);
          if (chart === undefined || chart.probed || chart.worked || curve.complete) continue;
          if (curve.real_quote_reserves < probeMinReserve) continue;
          if (state.positions.has(mint)) continue;
          if (state.maxBuyLamports(mint) < probeStake) continue;
          if (state.freeCashLamports() < probeStake + state.txFeeLamports() * 2n) continue;
          orders.push(buyOrder(state, mint, probeStake));
          chart.probed = true;
          chart.probeOpen = true;
          book.probesSent++;
          break; // one probe per batch
        }
      }

      return orders;
    },

    onDone(state, done) {
      void state;
      void done;
    },
  };
}

function latestBlockTime(batch: { events: { block_time: number | null }[] }): number {
  let t = -1;
  for (const e of batch.events) if (e.block_time !== null && e.block_time > t) t = e.block_time;
  return t;
}

// The entrypoint is main.ts; importing this module must never start the wire.
