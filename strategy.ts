// Deterministic Pump.fun bonding-curve strategy (v7) for agent-fun/replay/v2.
//
// Core thesis (upgraded from v6 with medium-term order-flow conditioning):
//   - Targets high-liquidity organic curves (real_quote_reserves >= 14 SOL, age <= 2500
//     slots, >= 8 distinct buyers, top-buyer share <= 35%, zero creator selling) with
//     constructive 300-slot net SOL inflow (netFlow300 >= 0) pulling back 20-48% from
//     their 1200-slot peak with active buyer confirmation.
//   - Controlled bottom accumulation (up to 1 add-on tranche while drawdown remains
//     >= 20% and position value holds >= 94% of cost basis) scales deployed size on
//     high-conviction dip bottoms without chasing rallies or averaging into collapsing knives.
//   - Selective winner re-entry (up to 3 total entries per coin ONLY if the previous exit
//     was profitable and after a 50-slot cooldown; zero re-entries after a losing trade)
//     compounds capital on proven multi-wave organic coins.
//   - Exits asymmetrically at +31% TP, -14% SL, 180-slot time stop, or immediate creator sell,
//     sized via harness-adjusted `marks` at 97% of the 1% real-reserve cap.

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
  flowWindowSlots: number;
  minNetFlowLamports: bigint;
  minDrawdown: number;
  maxDrawdown: number;
  minBuyers: number;
  maxTopShare: number;
  maxStakeLamports: bigint;
  minBuyLamports: bigint;
  maxAdds: number;
  addDelaySlots: number;
  addMinDrawdown: number;
  addMinHealthBps: bigint;
  maxEntriesOnWin: number;
  cooldownSlots: number;
  tpBps: bigint;
  slBps: bigint;
  maxHoldSlots: number;
  reserveCapSafetyBps: bigint;
  buySlippageBps: number;
  sellSlippageBps: number;
  maxExposureBpsOfEquity: bigint;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  minRqLamports: 14n * LAMPORTS_PER_SOL,
  maxRqLamports: 78n * LAMPORTS_PER_SOL,
  maxAgeSlots: 2500,
  lookbackSlots: 1200,
  flowWindowSlots: 300,
  minNetFlowLamports: 0n,
  minDrawdown: 0.20,
  maxDrawdown: 0.48,
  minBuyers: 8,
  maxTopShare: 0.35,
  maxStakeLamports: 2_500_000_000n,
  minBuyLamports: 10_000_000n,
  maxAdds: 1,
  addDelaySlots: 1,
  addMinDrawdown: 0.20,
  addMinHealthBps: 9_400n,
  maxEntriesOnWin: 3,
  cooldownSlots: 50,
  tpBps: 3_100n,
  slBps: 1_400n,
  maxHoldSlots: 180,
  reserveCapSafetyBps: 9_700n,
  buySlippageBps: 2_500,
  sellSlippageBps: 10_000,
  maxExposureBpsOfEquity: 6_500n,
};

const CURVE_FEE_BPS = 125n;

interface PricePoint {
  slot: number;
  price: number;
  signedSol: bigint;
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
  canReenter: boolean;
  coolUntilSlot: number;
  complete: boolean;
}

interface PositionMeta {
  openedSlot: number;
  lastAddDecidedSlot: number;
  adds: number;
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

function recentPeakAndFlow(
  book: CoinBook,
  slot: number,
  lookback: number,
  flowWindow: number,
): { high: number; netFlow: bigint } {
  let high = 0;
  let netFlow = 0n;
  const maxWin = lookback > flowWindow ? lookback : flowWindow;
  for (let i = book.history.length - 1; i >= 0; i--) {
    const pt = book.history[i]!;
    const dt = slot - pt.slot;
    if (dt > maxWin) break;
    if (dt <= lookback && pt.price > high) high = pt.price;
    if (dt <= flowWindow) netFlow += pt.signedSol;
  }
  return { high, netFlow };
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
        canReenter: true,
        coolUntilSlot: -1,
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
          b.history.push({ slot: e.slot, price, signedSol: e.is_buy ? sol : -sol });
          const retain = cfg.lookbackSlots > cfg.flowWindowSlots ? cfg.lookbackSlots : cfg.flowWindowSlots;
          while (b.history.length > 0 && slot - b.history[0]!.slot > retain + 50) {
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
          const bk = books.get(f.mint);
          if (bk !== undefined) bk.coolUntilSlot = slot + cfg.cooldownSlots;
          continue;
        }
        const m = meta.get(f.mint);
        if (f.status !== 'rejected' && m !== undefined) {
          m.txPaid += BigInt(f.tx_fee_lamports);
        }
        if (f.side === 'buy' && f.status === 'filled' && m === undefined) {
          meta.set(f.mint, {
            openedSlot: f.slot,
            lastAddDecidedSlot: f.decided_slot,
            adds: 0,
            exiting: false,
            txPaid: BigInt(f.tx_fee_lamports),
          });
        } else if (f.side === 'sell') {
          if (m !== undefined) m.exiting = false;
          if (!state.positions.has(f.mint)) {
            meta.delete(f.mint);
            const bk = books.get(f.mint);
            if (bk !== undefined) bk.coolUntilSlot = slot + cfg.cooldownSlots;
          }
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
      let equity = state.cash;
      for (const [mint, pos] of state.positions) {
        currentExposure += pos.cost_lamports;
        const mk = markMap.get(mint);
        const cv = state.curves.get(mint);
        const vq = mk !== undefined ? BigInt(mk.virtual_quote_reserves) : (cv?.virtual_quote_reserves ?? 0n);
        const vt = mk !== undefined ? BigInt(mk.virtual_token_reserves) : (cv?.virtual_token_reserves ?? 1n);
        const rq = mk !== undefined ? BigInt(mk.real_quote_reserves) : (cv?.real_quote_reserves ?? 0n);
        equity += estimateLiquidationValue(pos.token_amount, vq, vt, rq);
      }
      for (const po of state.pending.values()) {
        if (po.order.side === 'buy') currentExposure += BigInt(po.order.quote_lamports);
      }
      const maxExposure = (equity * cfg.maxExposureBpsOfEquity) / BPS;

      // 3. Manage exits & controlled bottom-adds on held positions (sorted by mint).
      const heldMints = [...state.positions.keys()].sort();
      for (const mint of heldMints) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint)!;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        let m = meta.get(mint);
        if (m === undefined) {
          m = {
            openedSlot: slot,
            lastAddDecidedSlot: slot,
            adds: 0,
            exiting: false,
            txPaid: txFee,
          };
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
          if (book !== undefined) book.canReenter = netExitVal > basis;
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: cfg.sellSlippageBps,
          });
          m.exiting = true;
          freeCash -= txFee;
          continue;
        }

        // Controlled bottom accumulation: add once only if still in dip zone and healthy.
        if (
          m.adds < cfg.maxAdds &&
          slot - m.lastAddDecidedSlot >= cfg.addDelaySlots &&
          book !== undefined &&
          !book.devSold &&
          !book.complete &&
          book.lastPrice > 0 &&
          basis > 0n &&
          netExitVal * BPS >= basis * cfg.addMinHealthBps
        ) {
          const { high: hi } = recentPeakAndFlow(book, slot, cfg.lookbackSlots, cfg.flowWindowSlots);
          const dd = hi > 0 ? 1 - book.lastPrice / hi : 0;
          if (dd >= cfg.addMinDrawdown) {
            const sizeCap = safeBuyCap(state, mint, mk);
            const stakeRoom = cfg.maxStakeLamports - pos.cost_lamports;
            const exposureRoom = maxExposure - currentExposure;
            let amount = sizeCap < stakeRoom ? sizeCap : stakeRoom;
            if (amount > exposureRoom) amount = exposureRoom;
            if (freeCash < amount + txFee * 2n) {
              const affordable = freeCash - txFee * 2n;
              if (affordable < amount) amount = affordable;
            }
            if (amount >= cfg.minBuyLamports) {
              orders.push({
                side: 'buy',
                mint,
                quote_lamports: amount,
                max_slippage_bps: cfg.buySlippageBps,
              });
              m.adds += 1;
              m.lastAddDecidedSlot = slot;
              freeCash -= amount + txFee;
              currentExposure += amount;
            }
          }
        }
      }

      // 4. Evaluate new entries (and selective winner re-entries) on touched curves.
      let openCount = state.committedPositionCount();
      for (const mint of touched) {
        if (orders.length >= cap) break;
        if (openCount >= state.hello.caps.max_open_positions) break;
        if (state.positions.has(mint) || hasPending(state, mint)) continue;

        const curve = state.curves.get(mint);
        const book = books.get(mint);
        if (curve === undefined || book === undefined || curve.complete || book.complete) continue;
        if (slot < book.coolUntilSlot) continue;
        if (!book.canReenter || book.entries >= cfg.maxEntriesOnWin) continue;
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

        const { high: recentHigh, netFlow } = recentPeakAndFlow(
          book,
          slot,
          cfg.lookbackSlots,
          cfg.flowWindowSlots,
        );
        if (recentHigh <= 0 || netFlow < cfg.minNetFlowLamports) continue;
        const dd = 1 - book.lastPrice / recentHigh;
        if (dd < cfg.minDrawdown || dd > cfg.maxDrawdown) continue;

        const sizeCap = safeBuyCap(state, mint, mk);
        const exposureRoom = maxExposure - currentExposure;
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
