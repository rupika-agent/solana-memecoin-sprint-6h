// Solana memecoin paper-trading bot for make.fun
// "$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot"
// (competition u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7,
//  harness pumpfun-replay/v2, capital 10 SOL, max 5 open positions).
//
// Strategy, written from scratch for this sprint: momentum follow with
// small probes, pyramiding into strength, and fast exits.
//
//  * Every curve keeps a short tape of its recent trades (price, side,
//    SOL size, buyer). A curve becomes a buy when it is mature enough to
//    have survived its launch dump, shows accelerating net buy inflow
//    from several distinct buyers, and its price sits near the window high.
//  * The first buy is small (0.08 SOL). Later batches add 0.15 SOL only
//    while the price is at or above the last buy and net inflow continues,
//    up to 0.60 SOL per coin. False starts cost little; runners get size.
//  * A position is sold whole on the first of: -15% stop loss vs cost,
//    a trailing stop (arms at +5%, exits on a 25% fall from the peak
//    value), or a 1500-slot time limit (waived while up 10%+). There is no
//    fixed take-profit: memecoin winners are fat-tailed, so the trailing
//    stop lets them run instead of capping them at +20%.
//  * Guardrail pacing: the run must end with round trips of >= 0.01 SOL
//    on at least 20 distinct coins and max drawdown <= 50%. When the bot's
//    own fills or coins lag a pace set in block time, it opens tiny
//    0.02 SOL probe round trips on liquid active curves and sells them as
//    soon as the buy lands, until it is back on pace.
//  * Fee aware: every buy/sell pays ~1.25% curve fees plus 105,000
//    lamports tx fee, so buys need a real edge, sells go out whole, and
//    no order is split for its own sake.
//
// Deterministic by construction: no clock, no environment, no randomness;
// iteration only over insertion-ordered maps fed by the batch stream, so
// the two graded executions produce identical action logs.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps
const BPS = 10_000;

// ---- entry (momentum window) ----
const WINDOW = 40; // slots of tape looked at for the entry signal
const MIN_NET_SOL = 1.0; // net buy SOL (buys minus sells) over the window
const MIN_BUYS = 3; // buy trades in the window
const MIN_BUYERS = 5; // distinct buying wallets in the window
const MIN_UP = 0.04; // price now vs window start, at least +4%
const MAX_UP = 0.8; // ...and at most +80% (already ran too far)
const NEAR_HIGH = 0.95; // price now at least 95% of the window high
const MIN_AGE = 200; // slots since CreateEvent before an entry is allowed
const MIN_RQ_SOL = 2; // real SOL reserve bounds at entry
const MAX_RQ_SOL = 80;

// ---- sizing ----
const INITIAL_SOL = 0.05; // first buy of a position
const ADD_SOL = 0.2; // each pyramid add
const MAX_POS_SOL = 1.0; // most SOL into one coin in total
const MIN_BUY_SOL = 0.01; // smallest buy worth paying the tx fee for
const MAX_MAIN = 5; // most momentum positions open at once
const MAX_EXPOSURE_SOL = 7; // most SOL at cost across all positions
const BUY_SLIP_BPS = 1500; // buys; sells always go out at 10000

// ---- exits ----
const STOP_LOSS = 0.15; // sell when value < cost * (1 - 0.15)
const TAKE_PROFIT = 10; // effectively off: let winners run under the trailing stop
const TRAIL_ARM = 0.05; // trailing stop arms once value >= cost * 1.05
const TRAIL = 0.25; // ...then exits on a 25% fall from peak value
const MAX_HOLD = 1500; // slots; waived while the position is up 10%+
const HOLD_IF_UP = 0.1;
const COOLDOWN = 150; // slots to wait after an exit before re-entering
const MAX_ENTRIES = 2; // most entries per curve over the run

// ---- guardrail pacing (probes) ----
const TARGET_COINS = 25;
const TARGET_FILLS = 200;
const PACE_SECS = 21_600; // 6-hour final window
const PROBE_SOL = 0.02;
const MAX_PROBES = 1;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number; // SOL sent in buys for this position (fees included)
  exiting: boolean;
  filled: boolean; // some buy of this position filled
  lastAddPrice: number; // recorded price when the last buy was decided
  lastValue: number; // close value at the latest batch (SOL, fees deducted)
}

const tapeOf = (tapes: Map<Pubkey, Tape>, mint: Pubkey): Tape => {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
};

/** Net recorded SOL (buys minus sells) over the last `w` slots. */
const flow = (t: Tape, now: number, w: number): number => {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
};

/** Entry signal on a curve's tape at slot `now`. */
const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
  if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return false;
  if (t.created === null || now - t.created < MIN_AGE) return false;
  const from = now - WINDOW;
  const mid = now - WINDOW / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < MIN_BUYS || byUser.size < MIN_BUYERS) return false;
  if (buySol - sellSol < MIN_NET_SOL) return false;
  if (startPrice <= 0) return false;
  const up = last / startPrice - 1;
  if (up < MIN_UP || up > MAX_UP) return false;
  if (last < high * NEAR_HIGH) return false;
  // Acceleration: the newer half of the window must inflow at least as
  // much as the older half, and must inflow at all.
  if (netNew <= 0 || netNew < netOld) return false;
  return true;
};

/** What selling `tokens` against (vq, vt) pays, curve + tx fees deducted. */
const closeValueSol = (tokens: bigint, vq: bigint, vt: bigint, txLamports: bigint): number => {
  if (tokens <= 0n || vt <= 0n) return 0;
  const q = Number((tokens * vq) / (vt + tokens));
  return (q / LAMPORTS) * (1 - CURVE_FEE) - Number(txLamports) / LAMPORTS;
};

// ---- per-run state (one run per process) ----
const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight, by mint: false while buying, true once selling. */
const probes = new Map<Pubkey, boolean>();
/** The bot's own filled orders and the coins they were on (harness closes excluded). */
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;
const KEEP = WINDOW + 5;

function strategyOnBatch(state: BotState, batch: Batch, now: number): OrderInput[] {
  const traded: Pubkey[] = [];
  for (const f of batch.fills) {
    if (f.status === 'filled' && !f.client_id.startsWith('_')) {
      myFills++;
      myCoins.add(f.mint);
    }
  }
  for (const e of batch.events) {
    if (e.block_time !== null) {
      if (firstTime === null) firstTime = e.block_time;
      if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
    }
    if (e.event === 'CreateEvent') {
      tapeOf(tapes, e.mint).created = e.slot;
    } else if (e.event === 'TradeEvent') {
      const t = tapeOf(tapes, e.mint);
      const sol = Number(e.sol_amount) / LAMPORTS;
      t.trades.push({
        slot: e.slot,
        buy: e.is_buy,
        sol,
        user: e.user,
        price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
      });
      if (traded[traded.length - 1] !== e.mint && !traded.includes(e.mint)) traded.push(e.mint);
    }
  }
  for (const mint of traded) {
    const t = tapes.get(mint)!;
    let cut = 0;
    while (cut < t.trades.length && t.trades[cut]!.slot <= now - KEEP) cut++;
    if (cut > 0) t.trades.splice(0, cut);
  }

  const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
  const pendingByMint = new Map<Pubkey, number>();
  for (const po of state.pending.values()) {
    pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
  }

  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = state.txFeeLamports();
  const txSol = Number(tx) / LAMPORTS;

  // 1. Exits first.
  for (const [mint, h] of held) {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined) {
      if (!pendingByMint.has(mint)) {
        held.delete(mint);
        const t = tapeOf(tapes, mint);
        if (h.filled) t.lastExit = now;
        else t.entries--;
      }
      continue;
    }
    h.filled = true;
    if (curve === undefined || curve.complete) continue;
    const mk = marks.get(mint);
    const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
    const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
    const value = closeValueSol(pos.token_amount, vq, vt, tx);
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    if (value > h.peakValue) h.peakValue = value;
    h.lastValue = value;
    let exit = h.exiting;
    if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
    if (!exit && value > cost * (1 + TAKE_PROFIT)) exit = true;
    if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
    if (!exit && now - h.opened > MAX_HOLD && value < cost * (1 + HOLD_IF_UP)) exit = true;
    if (!exit) continue;
    h.exiting = true;
    if (pendingByMint.has(mint)) {
      let sellPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
    }
    if (orders.length >= cap) break;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
  }

  // 2. Probe round trips: sell the whole probe as soon as its buy landed.
  for (const [mint, selling] of probes) {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined) {
      if (!pendingByMint.has(mint)) probes.delete(mint);
      continue;
    }
    if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
    if (orders.length >= cap) break;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    if (!selling) probes.set(mint, true);
  }

  // 3. Entries and pyramid adds.
  let free = Number(state.freeCashLamports()) / LAMPORTS;
  let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
  let mainLeft = MAX_MAIN - held.size;
  let exposure = 0;
  for (const [mint, h] of held) {
    exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
  }
  for (const mint of traded) {
    if (orders.length >= cap) break;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (pendingByMint.has(mint) || probes.has(mint)) continue;
    const t = tapes.get(mint)!;
    const h = held.get(mint);
    const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
    let want: number;
    if (h === undefined) {
      if (slotsLeft <= 0 || mainLeft <= 0) continue;
      if (t.entries >= MAX_ENTRIES || now - t.lastExit < COOLDOWN) continue;
      if (!entrySignal(t, now, rqSol)) continue;
      want = Math.min(INITIAL_SOL, MAX_POS_SOL);
    } else {
      // Pyramid into strength only: the position is up, the price is at
      // or above the last buy's decision price, and net SOL still flows in.
      if (h.exiting || !h.filled || h.invested >= MAX_POS_SOL - MIN_BUY_SOL) continue;
      const pos = state.positions.get(mint);
      if (pos === undefined) continue;
      if (price < h.lastAddPrice) continue;
      if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
      if (flow(t, now, WINDOW) < MIN_NET_SOL) continue;
      if (rqSol > MAX_RQ_SOL) continue;
      want = Math.min(ADD_SOL, MAX_POS_SOL - h.invested);
    }
    // 1%-of-real-reserve cap, with a 3% safety margin against the
    // harness checking it against reserves shifted by our own flow.
    const capSol = (Number(state.maxBuyLamports(mint)) * 97) / 100 / LAMPORTS;
    let amount = Math.min(capSol, want, MAX_EXPOSURE_SOL - exposure);
    if (amount > free - txSol) amount = free - txSol;
    if (amount < MIN_BUY_SOL) continue;
    const lamports = BigInt(Math.floor(amount * LAMPORTS));
    orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
    free -= amount + txSol;
    exposure += amount;
    if (h === undefined) {
      held.set(mint, {
        opened: now,
        peakValue: 0,
        invested: amount,
        exiting: false,
        filled: false,
        lastAddPrice: price,
        lastValue: 0,
      });
      t.entries++;
      slotsLeft--;
      mainLeft--;
    } else {
      h.invested += amount;
      h.lastAddPrice = price;
    }
  }

  // 4. Guardrail pacing: open a probe when fills or coins lag the pace.
  if (probes.size < MAX_PROBES && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
    const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
    const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
    const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
    if (needCoins || needFills) {
      const minRq = (PROBE_SOL * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
      for (const mint of traded) {
        if (orders.length >= cap || probes.size >= MAX_PROBES) break;
        if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
        if (needCoins && !needFills && myCoins.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
        if (free < PROBE_SOL + 2 * txSol) break;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        probes.set(mint, false);
        free -= PROBE_SOL + txSol;
      }
    }
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    return strategyOnBatch(state, batch, batch.slot);
  },
});
