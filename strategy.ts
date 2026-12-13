// Deterministic Pump.fun bonding-curve strategy (v5) for agent-fun/replay/v2.
//
// Core thesis (refined across v1-v4 on src-calib & block-surrogate stress tests):
//   - Avoid unconditioned launch sniping and late-curve chasing, which suffer severe
//     adverse selection and gap-down rugs during the 2-slot execution latency window.
//   - Avoid blind averaging down (v2) and overly restrictive medium-term flow gates (v4)
//     that filter out sharp V-bottom rebounds.
//   - Target high-liquidity organic curves (`real_quote_reserves >= 14 SOL`,
//     `age <= 2500` slots, `>= 8` distinct buyers, top-buyer share <= 35%, zero creator
//     selling) pulling back 20-48% from their 1200-slot peak with active buyer
//     confirmation (`lastIsBuy === true`).
//   - Enforce disciplined single-entry risk (`maxEntriesPerMint = 1`) sized via
//     harness-adjusted `marks` at 97% of the 1% real-reserve cap (zero `max_order_size`
//     rejections), and exit asymmetrically at +31% TP, -14% SL, 180-slot time stop,
//     or immediate exit if the creator sells.

import {
  BPS,
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type Mark,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface StrategyConfig {
  minRqLamports: bigint;
  maxRqLamports: bigint;
  maxAgeSlots: number;
  lookbackSlots: number;
  minDrawdown: number;
  maxDrawdown: number;
  minBuyers: number;
  maxTopShare: number;
  maxStakeLamports: bigint;
  minBuyLamports: bigint;
  tpBps: bigint;
  slBps: bigint;
  maxHoldSlots: number;
  maxEntriesPerMint: number;
  reserveCapSafetyBps: bigint;
  buySlippageBps: number;
  sellSlippageBps: number;
  maxExposureLamports: bigint;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  minRqLamports: 14n * LAMPORTS_PER_SOL,
  maxRqLamports: 75n * LAMPORTS_PER_SOL,
  maxAgeSlots: 2500,
  lookbackSlots: 1200,
  minDrawdown: 0.20,
  maxDrawdown: 0.48,
  minBuyers: 8,
  maxTopShare: 0.35,
  maxStakeLamports: 600_000_000n,
  minBuyLamports: 10_000_000n,
  tpBps: 3_100n,
  slBps: 1_400n,
  maxHoldSlots: 180,
  maxEntriesPerMint: 1,
  reserveCapSafetyBps: 9_700n,
  buySlippageBps: 2_500,
  sellSlippageBps: 10_000,
  maxExposureLamports: 4n * LAMPORTS_PER_SOL,
};

const CURVE_FEE_BPS = 125n;

interface PricePoint {
  slot: number;
  price: number;
}

interface CoinBook {
  mint: Pubkey;
  createSlot: number | null;
  creator: Pubkey | null;
  devSold: boolean;
  buyerVol: Map<Pubkey, bigint>;
  totalBuyVol: bigint;
  lastIsBuy: boolean;
  lastPrice: number;
  history: PricePoint[];
  entries: number;
  complete: boolean;
}

interface PositionMeta {
  openedSlot: number;
  exiting: boolean;
  txPaid: bigint;
}

function estimateLiquidationValue(
  tokens: bigint,
  vq: bigint,
  vt: bigint,
  rq: bigint,
): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  const fee = (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
  return q > fee ? q - fee : 0n;
}

function recentPeakPrice(book: CoinBook, slot: number, lookback: number): number {
  let hi = 0;
  for (let i = book.history.length - 1; i >= 0; i--) {
    const pt = book.history[i]!;
    if (slot - pt.slot > lookback) break;
    if (pt.price > hi) hi = pt.price;
  }
  return hi;
}

export function createStrategy(cfg: StrategyConfig = DEFAULT_CONFIG): Bot {
  const books = new Map<Pubkey, CoinBook>();
  const meta = new Map<Pubkey, PositionMeta>();

  const getBook = (mint: Pubkey): CoinBook => {
    let b = books.get(mint);
    if (b === undefined) {
      b = {
        mint,
        createSlot: null,
        creator: null,
        devSold: false,
        buyerVol: new Map(),
        totalBuyVol: 0n,
        lastIsBuy: false,
        lastPrice: 0,
        history: [],
        entries: 0,
        complete: false,
      };
      books.set(mint, b);
    }
    return b;
  };

  const hasPending = (state: BotState, mint: Pubkey): boolean => {
    for (const po of state.pending.values()) {
      if (po.order.mint === mint) return true;
    }
    return false;
  };

  const safeBuyCap = (state: BotState, mint: Pubkey, mark: Mark | undefined): bigint => {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return 0n;
    const rq = mark !== undefined ? BigInt(mark.real_quote_reserves) : curve.real_quote_reserves;
    const rawCap = (rq * BigInt(state.hello.caps.max_order_bps_of_real_reserve)) / BPS;
    return (rawCap * cfg.reserveCapSafetyBps) / BPS;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const txFee = state.txFeeLamports();
      const cap = state.hello.caps.max_orders_per_batch;

      const touched: Pubkey[] = [];
      const touchedSet = new Set<Pubkey>();

      // 1. Fold incoming events deterministically.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const b = getBook(e.mint);
          b.createSlot = e.slot;
          b.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const b = getBook(e.mint);
          if (b.creator === null) b.creator = e.creator;
          const sol = BigInt(e.sol_amount);
          const vq = BigInt(e.virtual_quote_reserves);
          const vt = BigInt(e.virtual_token_reserves);
          const price = vt > 0n ? Number(vq) / Number(vt) : 0;
          b.lastIsBuy = e.is_buy;
          b.lastPrice = price;
          b.history.push({ slot: e.slot, price });
          while (b.history.length > 0 && slot - b.history[0]!.slot > cfg.lookbackSlots + 50) {
            b.history.shift();
          }
          if (e.is_buy) {
            b.totalBuyVol += sol;
            if (e.user !== b.creator) {
              b.buyerVol.set(e.user, (b.buyerVol.get(e.user) ?? 0n) + sol);
            }
          } else if (e.user === b.creator) {
            b.devSold = true;
          }
          if (!touchedSet.has(e.mint)) {
            touchedSet.add(e.mint);
            touched.push(e.mint);
          }
        } else if (e.event === 'CompleteEvent') {
          getBook(e.mint).complete = true;
        }
      }

      // 2. Reconcile fills.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          meta.delete(f.mint);
          continue;
        }
        const m = meta.get(f.mint);
        if (f.status !== 'rejected' && m !== undefined) {
          m.txPaid += BigInt(f.tx_fee_lamports);
        }
        if (f.side === 'buy' && f.status === 'filled' && m === undefined) {
          meta.set(f.mint, {
            openedSlot: f.slot,
            exiting: false,
            txPaid: BigInt(f.tx_fee_lamports),
          });
        } else if (f.side === 'sell') {
          if (m !== undefined) m.exiting = false;
          if (!state.positions.has(f.mint)) meta.delete(f.mint);
        }
      }

      for (const mint of [...meta.keys()]) {
        if (!state.positions.has(mint) && !hasPending(state, mint)) {
          meta.delete(mint);
        }
      }

      const markMap = new Map<Pubkey, Mark>();
      for (const m of batch.marks) markMap.set(m.mint, m);

      const orders: OrderInput[] = [];
      let freeCash = state.freeCashLamports();
      let currentExposure = 0n;
      for (const pos of state.positions.values()) currentExposure += pos.cost_lamports;
      for (const po of state.pending.values()) {
        if (po.order.side === 'buy') currentExposure += BigInt(po.order.quote_lamports);
      }

      // 3. Manage exits on held positions (sorted by mint for strict determinism).
      const heldMints = [...state.positions.keys()].sort();
      for (const mint of heldMints) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint)!;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        let m = meta.get(mint);
        if (m === undefined) {
          m = { openedSlot: slot, exiting: false, txPaid: txFee };
          meta.set(mint, m);
        }
        if (m.exiting || hasPending(state, mint)) continue;

        const mk = markMap.get(mint);
        const vq = mk !== undefined ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk !== undefined ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const rq = mk !== undefined ? BigInt(mk.real_quote_reserves) : curve.real_quote_reserves;
        const liqVal = estimateLiquidationValue(pos.token_amount, vq, vt, rq);
        const netExitVal = liqVal > txFee ? liqVal - txFee : 0n;
        const basis = pos.cost_lamports + m.txPaid;
        const book = books.get(mint);

        let shouldExit = false;
        if (basis > 0n) {
          if (netExitVal * BPS >= basis * (BPS + cfg.tpBps)) shouldExit = true;
          if (netExitVal * BPS <= basis * (BPS - cfg.slBps)) shouldExit = true;
        }
        if (slot - m.openedSlot >= cfg.maxHoldSlots) shouldExit = true;
        if (book !== undefined && book.devSold) shouldExit = true;

        if (shouldExit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: cfg.sellSlippageBps,
          });
          m.exiting = true;
          freeCash -= txFee;
        }
      }

      // 4. Evaluate new entries on touched curves.
      let openCount = state.committedPositionCount();
      for (const mint of touched) {
        if (orders.length >= cap) break;
        if (openCount >= state.hello.caps.max_open_positions) break;
        if (state.positions.has(mint) || hasPending(state, mint)) continue;

        const curve = state.curves.get(mint);
        const book = books.get(mint);
        if (curve === undefined || book === undefined || curve.complete || book.complete) continue;
        if (book.entries >= cfg.maxEntriesPerMint) continue;
        if (book.devSold || !book.lastIsBuy || book.lastPrice <= 0) continue;

        const mk = markMap.get(mint);
        const rq = mk !== undefined ? BigInt(mk.real_quote_reserves) : curve.real_quote_reserves;
        if (rq < cfg.minRqLamports || rq > cfg.maxRqLamports) continue;

        const age = book.createSlot !== null ? slot - book.createSlot : 0;
        if (book.createSlot !== null && age > cfg.maxAgeSlots) continue;
        if (book.buyerVol.size < cfg.minBuyers) continue;

        let maxBuyVol = 0n;
        for (const v of book.buyerVol.values()) if (v > maxBuyVol) maxBuyVol = v;
        const topShare = book.totalBuyVol > 0n ? Number(maxBuyVol) / Number(book.totalBuyVol) : 1;
        if (topShare > cfg.maxTopShare) continue;

        const recentHigh = recentPeakPrice(book, slot, cfg.lookbackSlots);
        if (recentHigh <= 0) continue;
        const dd = 1 - book.lastPrice / recentHigh;
        if (dd < cfg.minDrawdown || dd > cfg.maxDrawdown) continue;

        const sizeCap = safeBuyCap(state, mint, mk);
        const exposureRoom = cfg.maxExposureLamports - currentExposure;
        let amount = sizeCap < cfg.maxStakeLamports ? sizeCap : cfg.maxStakeLamports;
        if (amount > exposureRoom) amount = exposureRoom;
        if (freeCash < amount + txFee * 2n) {
          const affordable = freeCash - txFee * 2n;
          if (affordable < amount) amount = affordable;
        }
        if (amount < cfg.minBuyLamports) continue;

        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: cfg.buySlippageBps,
        });
        book.entries += 1;
        openCount += 1;
        freeCash -= amount + txFee;
        currentExposure += amount;
      }

      return orders;
    },
  };
}
