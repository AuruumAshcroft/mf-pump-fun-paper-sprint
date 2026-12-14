// Two-sleeve paper trader for the pump.fun bonding-curve replay.
//
// What the dev tape teaches: chasing a young curve that just ran up is exit
// liquidity for bundled wallets, and every sleeve of this bot is built to avoid
// paying that toll. Entries only happen in two situations where the crowd, not
// one wallet, is doing the work:
//
//   C. Absorption dip (below) is the primary sleeve; a small clean-launch
//      sleeve adds diversification. A strong-young momentum sleeve was tested
//      and removed: on the dev tape it was the main source of bleed.
//   B. Clean launch: creator put in a modest buy (not zero, not a whale stack),
//      only a handful of other buyers in the create slot (not a bundle), no
//      sells yet, and the curve already holds a couple of SOL a few slots in.
//      Tiny toe-dip; size only comes if price confirms.
//   C. Absorption dip: a mature curve down hard from its recent high while net
//      flow has already turned back positive with broad buying — sellers are
//      being absorbed, not chased.
//
// Sizing is asymmetric and fee-aware: small first buys, adds only after price
// steps up from the last buy with flow still positive, so losers stay cheap and
// runners earn size. Overall scale is deliberately moderate: at full size the
// dev score leaned on a few coins and rebuilt-window stress copies bled too
// much, so stakes were scaled down until the stress median was shallow while
// the dev score stayed clearly positive. Exits: hard stop, trailing stop once
// the trade has paid its fees several times over, a partial take-profit that
// banks half and lets the
// rest ride, a flow-fade exit, and a time stop. A drawdown halt stops new
// entries well before the 50% guardrail matters.
//
// Guardrail: at least 20 coins need a round trip of at least 0.01 SOL. Sleeve
// trades usually cover it, but the final window is 6 hours, so pacing probes
// (0.012 SOL on liquid, inflow-positive curves, sold on landing) top the count
// up early. One slot is reserved for probes until the bar is met.
//
// Deterministic: no clock, no randomness, no environment; insertion-ordered
// maps only, ties broken on mint address.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Sleeve B: clean launch. */
  bMaxAge: number;
  bMinDevBuy: number;
  bMaxDevBuy: number;
  bMaxLaunchBuyers: number;
  bMinRq: number;
  bInitial: number;
  bStake: number;
  /** Sleeve C: absorption dip. */
  cMinAge: number;
  cMinRq: number;
  cDdMin: number;
  cDdMax: number;
  cMinNet: number;
  cMinBuyers: number;
  cInitial: number;
  cStake: number;
  /** Shared entry quality. */
  maxSellShare: number;
  maxBuyerShare: number;
  creatorSellVeto: number;
  /** Adds. */
  addStep: number;
  addGrowth: number;
  minBuySol: number;
  buySlipBps: number;
  maxMain: number;
  maxExposureSol: number;
  /** Exits. */
  stopLoss: number;
  trailArm: number;
  trail: number;
  tpMultiple: number;
  fadeNet: number;
  maxHold: number;
  holdIfUp: number;
  cooldown: number;
  ddHalt: number;
  /** Guardrail probes. */
  targetTrips: number;
  paceSecs: number;
  probeSol: number;
  probeMinRq: number;
}

export const DEFAULT_PARAMS: Params = {
  bMaxAge: 12,
  bMinDevBuy: 0.1,
  bMaxDevBuy: 1,
  bMaxLaunchBuyers: 2,
  bMinRq: 2,
  bInitial: 0.015,
  bStake: 0.09,
  cMinAge: 500,
  cMinRq: 15,
  cDdMin: 0.28,
  cDdMax: 0.55,
  cMinNet: 1,
  cMinBuyers: 8,
  cInitial: 0.12,
  cStake: 0.72,
  maxSellShare: 0.5,
  maxBuyerShare: 0.45,
  creatorSellVeto: 0.2,
  addStep: 0.25,
  addGrowth: 1.2,
  minBuySol: 0.01,
  buySlipBps: 1500,
  maxMain: 4,
  maxExposureSol: 3,
  stopLoss: 0.18,
  trailArm: 0.25,
  trail: 0.35,
  tpMultiple: 1.8,
  fadeNet: 1.5,
  maxHold: 3000,
  holdIfUp: 0.3,
  cooldown: 600,
  ddHalt: 0.18,
  targetTrips: 24,
  paceSecs: 5400,
  probeSol: 0.012,
  probeMinRq: 4,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator, per side, approximately
const QUALIFYING_BUY = 0.01;
const FLOW_WINDOW = 25;
const HIGH_WINDOW = 1000;

interface Print {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  prints: Print[];
  devBuy: number;
  launchBuyers: Set<string>;
  launchSell: number;
  entries: number;
  lastExit: number;
}

type Sleeve = 'B' | 'C';

interface Held {
  sleeve: Sleeve;
  opened: number;
  invested: number;
  stake: number;
  lastBuyPrice: number;
  peakValue: number;
  lastValue: number;
  exiting: boolean;
  filled: boolean;
  tookProfit: boolean;
}

interface WindowStats {
  buy: number;
  sell: number;
  buyers: number;
  net: number;
  high: number;
  last: number;
  creatorSold: number;
  topShare: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, 'buying' | 'selling'>();
  const probedBefore = new Set<Pubkey>();
  const qualifyingBuys = new Set<Pubkey>();
  const completedTrips = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let peakEquity = 0;
  let halted = false;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null, creator: null, prints: [], devBuy: 0,
        launchBuyers: new Set(), launchSell: 0, entries: 0, lastExit: -1e12,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  const stats = (t: Tape, now: number, w: number): WindowStats => {
    let buy = 0, sell = 0, high = 0, last = 0, creatorSold = 0;
    const byBuyer = new Map<string, number>();
    // Walk backwards and stop at the window edge: tapes keep ~1000 slots for
    // the drawdown high, but flow stats only need the last few dozen.
    for (let i = t.prints.length - 1; i >= 0; i--) {
      const pr = t.prints[i]!;
      if (pr.slot <= now - w) break;
      if (last === 0) last = pr.price;
      if (pr.buy) {
        buy += pr.sol;
        byBuyer.set(pr.user, (byBuyer.get(pr.user) ?? 0) + pr.sol);
      } else {
        sell += pr.sol;
        if (t.creator !== null && pr.user === t.creator) creatorSold += pr.sol;
      }
      if (pr.price > high) high = pr.price;
    }
    let top = 0;
    for (const v of byBuyer.values()) if (v > top) top = v;
    return {
      buy, sell, buyers: byBuyer.size, net: buy - sell, high, last,
      creatorSold, topShare: buy > 0 ? top / buy : 1,
    };
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.prints.length - 1; i >= 0; i--) {
      const pr = t.prints[i]!;
      if (pr.slot <= now - w) break;
      net += pr.buy ? pr.sol : -pr.sol;
    }
    return net;
  };

  /** Which sleeve (if any) wants this curve now, with a ranking score. */
  const classify = (
    t: Tape, now: number, rq: number, price: number,
  ): { sleeve: Sleeve; score: number; initial: number; stake: number } | null => {
    if (t.created === null) return null;
    const age = now - t.created;
    // Cheap prefilters first: most traded curves qualify for neither sleeve,
    // and window stats are only worth computing for plausible candidates.
    const cPlausible = age >= p.cMinAge && rq >= p.cMinRq;
    const bPlausible =
      age >= 1 && age <= p.bMaxAge && rq >= p.bMinRq &&
      t.devBuy >= p.bMinDevBuy && t.devBuy <= p.bMaxDevBuy &&
      t.launchBuyers.size <= p.bMaxLaunchBuyers && t.launchSell === 0;
    if (!cPlausible && !bPlausible) return null;
    const s = stats(t, now, FLOW_WINDOW);
    const quality =
      s.creatorSold <= p.creatorSellVeto &&
      s.topShare <= p.maxBuyerShare &&
      (s.buy <= 0 || s.sell <= p.maxSellShare * s.buy);

    // C: absorption dip on a mature curve.
    if (cPlausible && s.buyers >= p.cMinBuyers && s.net >= p.cMinNet && quality) {
      let hi = 0;
      for (const pr of t.prints) if (pr.price > hi) hi = pr.price;
      if (hi > 0) {
        const dd = 1 - price / hi;
        if (dd >= p.cDdMin && dd <= p.cDdMax) {
          return { sleeve: 'C', score: 2 + s.buyers * 0.05 + dd, initial: p.cInitial, stake: p.cStake };
        }
      }
    }
    // B: clean launch, modest dev buy, no bundle, no sells in the create slot.
    if (bPlausible && s.creatorSold === 0) {
      return { sleeve: 'B', score: 1 + rq * 0.05, initial: p.bInitial, stake: p.bStake };
    }
    return null;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy' && Number(f.quote_lamports) / LAMPORTS >= QUALIFYING_BUY) {
          qualifyingBuys.add(f.mint);
        }
        if (f.side === 'sell' && qualifyingBuys.has(f.mint)) completedTrips.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.prints.push({
            slot: e.slot, buy: e.is_buy, sol, user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
          if (t.created !== null && e.slot === t.created) {
            if (e.is_buy && e.user === t.creator) t.devBuy += sol;
            else if (e.is_buy) t.launchBuyers.add(e.user);
            else t.launchSell += sol;
          }
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.prints.length && t.prints[cut]!.slot <= now - HIGH_WINDOW - 10) cut++;
        if (cut > 0) t.prints.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingMints = new Set<Pubkey>();
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingMints.add(po.order.mint);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const cap = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];

      const closeValue = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        if (vt + tokens <= 0) return 0;
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      let equity = Number(state.cash) / LAMPORTS;
      for (const mint of state.positions.keys()) equity += Math.max(closeValue(mint), 0);
      if (equity > peakEquity) peakEquity = equity;
      if (peakEquity > 0 && equity < peakEquity * (1 - p.ddHalt)) halted = true;
      if (halted && equity > peakEquity * (1 - p.ddHalt / 2)) halted = false;

      // ---- Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) {
            held.delete(mint);
            if (h.filled) tapeOf(mint).lastExit = now;
          }
          continue;
        }
        h.filled = true;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || sellPending.has(mint)) continue;
        const value = closeValue(mint);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        h.lastValue = value;
        if (value > h.peakValue) h.peakValue = value;

        if (
          p.tpMultiple > 0 && !h.tookProfit && !h.exiting &&
          value >= cost * p.tpMultiple && orders.length < cap
        ) {
          h.tookProfit = true;
          h.peakValue = value / 2;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: 10_000 });
          continue;
        }
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && value < cost * 1.1 && flow(tapeOf(mint), now, FLOW_WINDOW) < -p.fadeNet) exit = true;
        const holdLimit = h.sleeve === 'B' && !h.tookProfit ? Math.min(p.maxHold, 600) : p.maxHold;
        if (!exit && now - h.opened > holdLimit && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit || orders.length >= cap) continue;
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // ---- Probe exits.
      for (const [mint] of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= cap) break;
        probes.set(mint, 'selling');
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // ---- Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      const barMet = completedTrips.size >= p.targetTrips;
      const mainCap = barMet ? p.maxMain + 1 : p.maxMain;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      const sendBuy = (mint: Pubkey, want: number): number => {
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure, free - tx);
        if (amount < p.minBuySol || orders.length >= cap) return 0;
        amount = Math.floor(amount * LAMPORTS) / LAMPORTS;
        orders.push({
          side: 'buy', mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + tx;
        exposure += amount;
        return amount;
      };

      if (!halted) {
        // Adds into confirmed strength first.
        for (const [mint, h] of held) {
          if (orders.length >= cap) break;
          if (h.exiting || h.tookProfit || !h.filled || pendingMints.has(mint) || probes.has(mint)) continue;
          if (h.invested >= h.stake - p.minBuySol) continue;
          const curve = state.curves.get(mint);
          const pos = state.positions.get(mint);
          if (curve === undefined || curve.complete || pos === undefined) continue;
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          if (price < h.lastBuyPrice * (1 + p.addStep)) continue;
          if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * 0.95) continue;
          if (flow(tapeOf(mint), now, FLOW_WINDOW) <= 0) continue;
          const want = Math.min(Math.max(0.05, h.invested * p.addGrowth), h.stake - h.invested);
          const sent = sendBuy(mint, want);
          if (sent > 0) {
            h.invested += sent;
            h.lastBuyPrice = price;
          }
        }

        // Fresh entries, best score first.
        interface Cand { mint: Pubkey; score: number; sleeve: Sleeve; initial: number; stake: number; price: number }
        const cands: Cand[] = [];
        if (held.size < mainCap && slotsLeft > 0) {
          for (const mint of traded) {
            if (held.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const t = tapes.get(mint)!;
            if (t.entries >= 1 || now - t.lastExit < p.cooldown) continue;
            const rq = Number(curve.real_quote_reserves) / LAMPORTS;
            const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
            const c = classify(t, now, rq, price);
            if (c !== null) cands.push({ mint, price, ...c });
          }
          cands.sort((x, y) => y.score - x.score || (x.mint < y.mint ? -1 : 1));
        }
        for (const c of cands) {
          if (orders.length >= cap || held.size >= mainCap || slotsLeft <= 0) break;
          const sent = sendBuy(c.mint, c.initial);
          if (sent <= 0) continue;
          held.set(c.mint, {
            sleeve: c.sleeve, opened: now, invested: sent, stake: c.stake,
            lastBuyPrice: c.price, peakValue: 0, lastValue: 0,
            exiting: false, filled: false, tookProfit: false,
          });
          tapeOf(c.mint).entries++;
          slotsLeft--;
        }
      }

      // ---- Guardrail pacing probes (even while halted: the bar is binary).
      if (probes.size === 0 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const elapsed = Math.max(lastTime - firstTime, 0);
        const due = Math.ceil(p.targetTrips * Math.min(1, elapsed / p.paceSecs));
        if (completedTrips.size + probes.size + held.size < due && free >= p.probeSol + 2 * tx && orders.length < cap) {
          let best: Pubkey | null = null;
          let bestRq = -1;
          for (const mint of traded) {
            if (held.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
            if (completedTrips.has(mint) || probedBefore.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const rq = Number(curve.real_quote_reserves) / LAMPORTS;
            if (rq < p.probeMinRq || rq <= bestRq) continue;
            if (flow(tapeOf(mint), now, FLOW_WINDOW) < 0) continue;
            best = mint;
            bestRq = rq;
          }
          if (best !== null) {
            orders.push({
              side: 'buy', mint: best,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(best, 'buying');
            probedBefore.add(best);
          }
        }
      }
      return orders;
    },
  };
}
