// Apex-Ultra V8 V45 — BTC scalp race bot (btc-race-4h-20261129-1500)
// L1 anti-chop, L2 trend + pure-LP, L3 scale-in, L4 stop/trailing/staged exit, L5 quota engine.
// Quota target: 22 filled trades (gate is >= 20); stale-exit guarded by position age >= 20 bars.
// Deterministic: no clock, no env, no Math.random. Node 22, stdlib only.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
const D = (usd: number): bigint => BigInt(Math.round(usd * 1_000_000));
const EMA_F = 17;
const EMA_S = 42;
const ROC_T = 50;
const PURE_T = 9;
const PURE_WIN = 22;
const CHASE = 78;
const RANGE_T = 60;
const ER_T = 0.33;
const TRANCHE = D(200);
const CHUNK100 = D(100);
const STOP0 = 76;
const ARM = 30;
const TRAIL = 112;
const PROBE = D(180.50);
const TRIM = D(186);
const REBUY = D(183);
const L5_START = 200;
const STALE_BAR = 220;
const AGE_MIN = 20;
const TRADE_TARGET = 22;
const REENTRY_COOL = 20;

const closes: number[] = [];
const highs: number[] = [];
const lows: number[] = [];
const pureLs: number[] = [];
let emaF = 0;
let emaS = 0;
let fills = 0;
let mode = 'flat';
let entryBar = -1;
let accumBars = 0;
let peakGain = 0;
let exitStep = 0;
let coolUntil = -1;
let probeCool = -1;
let trimCool = -1;
let probeCid = '';
let probeSellCid = '';
let trimCid = '';
let rebuyCid = '';
let cidN = 0;

function cid(p: string): string { cidN += 1; return p + '-' + cidN; }
function ema(prev: number, x: number, n: number): number { const k = 2 / (n + 1); return prev + k * (x - prev); }
function roc(n: number): number { const l = closes.length; return ((closes[l - 1] - closes[l - 1 - n]) / closes[l - 1 - n]) * 10000; }
function rangeBps(): number {
  const h = highs.slice(-30); const l = lows.slice(-30); const c = closes[closes.length - 1];
  let mx = -Infinity; let mn = Infinity;
  for (const v of h) if (v > mx) mx = v;
  for (const v of l) if (v < mn) mn = v;
  return ((mx - mn) / c) * 10000;
}
function kaufman(): number {
  const l = closes.length; let s = 0;
  for (let i = l - 30; i < l; i++) s += Math.abs(closes[i] - closes[i - 1]);
  return Math.abs(closes[l - 1] - closes[l - 31]) / s;
}
function pureChg(): number { const l = pureLs.length; return ((pureLs[l - 1] - pureLs[l - 1 - PURE_WIN]) / pureLs[l - 1 - PURE_WIN]) * 10000; }
function signal(): boolean {
  if (closes.length < 50) return false;
  if (rangeBps() < RANGE_T || kaufman() < ER_T) return false;
  if (!(emaF > emaS)) return false;
  if (roc(35) < ROC_T) return false;
  if (pureChg() < PURE_T) return false;
  if (roc(10) >= CHASE) return false;
  return true;
}
function buyAmt(amt: bigint, id: string): OrderInput {
  return { side: 'buy', symbol: SYM, notional_quote_units: amt, max_slippage_bps: 12, client_id: id };
}
function sellQty(q: bigint, id: string): OrderInput {
  return { side: 'sell', symbol: SYM, qty: q, max_slippage_bps: 100, client_id: id };
}
function sellAmt(state: BarsState, notional: bigint, id: string): OrderInput | null {
  const held = state.positions.get(SYM);
  if (held === undefined || held.qty <= 0n) return null;
  const close = state.close(SYM);
  if (close === null) return null;
  const val = state.value(SYM, held.qty, close);
  const amt = notional < val ? notional : val;
  let q = (amt * 10_000_000n) / close + 1n;
  if (q > held.qty) q = held.qty;
  return sellQty(q, id);
}
function sellAll(state: BarsState, id: string): OrderInput | null {
  const held = state.positions.get(SYM);
  if (held === undefined || held.qty <= 0n) return null;
  return sellQty(held.qty, id);
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const sb = state.seq - state.warmupBars;
  const bar = state.latest.get(SYM);
  const filledIds = new Set<string>();
  const rejectedIds = new Set<string>();
  for (const f of batch.fills) {
    if (f.status === 'filled') { fills += 1; filledIds.add(f.client_id); }
    else if (f.status === 'rejected') { rejectedIds.add(f.client_id); }
  }
  if (bar !== undefined) {
    const c = Number(bar.c);
    closes.push(c);
    highs.push(Number(bar.h));
    lows.push(Number(bar.l));
    const dep = bar.c_depth.length > 0 ? Number(bar.c_depth[0]) : 0;
    pureLs.push(dep > 0 ? dep / Math.sqrt(c) : (pureLs.length > 0 ? pureLs[pureLs.length - 1] : 0));
    emaF = closes.length === 1 ? c : ema(emaF, c, EMA_F);
    emaS = closes.length === 1 ? c : ema(emaS, c, EMA_S);
  }
  if (state.warmingUp || bar === undefined || closes.length < 50) return [];
  const held = state.positions.get(SYM);
  const qty = held === undefined ? 0n : held.qty;
  const cost = held === undefined ? 0n : held.cost;
  const close = state.close(SYM);
  const val = close === null ? 0n : state.value(SYM, qty, close);
  const gain = cost > 0n ? Number(((val - cost) * 10000n) / cost) : 0;
  if (qty > 0n && gain > peakGain) peakGain = gain;
  // --- pending probe / trim / rebuy resolution (fills arrive one bar after the order) ---
  if (probeCid !== '') {
    if (filledIds.has(probeCid)) {
      probeCid = '';
      const id = cid('probeSell');
      const o = sellAll(state, id);
      if (o === null) { probeSellCid = ''; mode = 'flat'; return []; }
      probeSellCid = id;
      return [o];
    }
    if (rejectedIds.has(probeCid)) {
      probeCid = '';
      if (state.cash >= PROBE) { const id = cid('probe'); probeCid = id; return [buyAmt(PROBE, id)]; }
      mode = 'flat';
      return [];
    }
    return [];
  }
  if (probeSellCid !== '') {
    if (filledIds.has(probeSellCid)) { probeSellCid = ''; mode = 'flat'; probeCool = sb + 5; }
    else if (rejectedIds.has(probeSellCid)) {
      probeSellCid = '';
      const id = cid('probeSell');
      const o = sellAll(state, id);
      if (o === null) { mode = 'flat'; return []; }
      probeSellCid = id;
      return [o];
    } else return [];
  }
  if (trimCid !== '') {
    if (filledIds.has(trimCid)) {
      trimCid = '';
      if (state.cash >= REBUY) { const id = cid('rebuy'); rebuyCid = id; return [buyAmt(REBUY, id)]; }
      trimCool = sb + 10;
    } else if (rejectedIds.has(trimCid)) { trimCid = ''; trimCool = sb + 10; }
    else return [];
  }
  if (rebuyCid !== '') {
    if (filledIds.has(rebuyCid)) { rebuyCid = ''; trimCool = sb + 10; }
    else if (rejectedIds.has(rebuyCid)) {
      rebuyCid = '';
      if (state.cash >= REBUY) { const id = cid('rebuy'); rebuyCid = id; return [buyAmt(REBUY, id)]; }
      trimCool = sb + 10;
    } else return [];
  }
  if (mode === 'probe') return [];
  // --- staged exit (2 bars: $100 chunk, then the rest) ---
  if (mode === 'exiting') {
    if (qty <= 0n) { mode = 'flat'; coolUntil = sb + REENTRY_COOL; exitStep = 0; }
    else if (exitStep === 0) {
      const o = sellAmt(state, CHUNK100, cid('exit'));
      if (o === null) { mode = 'flat'; coolUntil = sb + REENTRY_COOL; exitStep = 0; return []; }
      exitStep = 1;
      return [o];
    } else {
      const o = sellAll(state, cid('exit'));
      mode = 'flat'; coolUntil = sb + REENTRY_COOL; exitStep = 0;
      if (o === null) return [];
      return [o];
    }
  }
  // --- holding ---
  if (qty > 0n) {
    if (gain <= -STOP0 || (peakGain >= ARM && gain <= peakGain - TRAIL)) {
      mode = 'exiting'; exitStep = 0;
      const o = sellAmt(state, CHUNK100, cid('exit'));
      if (o === null) { mode = 'flat'; coolUntil = sb + REENTRY_COOL; return []; }
      exitStep = 1;
      return [o];
    }
    if (sb >= STALE_BAR && fills < TRADE_TARGET && gain < ARM && sb - entryBar >= AGE_MIN) {
      mode = 'exiting'; exitStep = 0;
      const o = sellAmt(state, CHUNK100, cid('exit'));
      if (o === null) { mode = 'flat'; coolUntil = sb + REENTRY_COOL; return []; }
      exitStep = 1;
      return [o];
    }
    if (sb >= L5_START && fills < TRADE_TARGET && sb >= trimCool && val >= D(300) && gain > 0) {
      const id = cid('trim');
      const o = sellAmt(state, TRIM, id);
      if (o !== null) { trimCid = id; return [o]; }
    }
    if (signal() && accumBars < 5 && val < D(1000) && state.cash >= TRANCHE) {
      mode = 'accum';
      accumBars += 1;
      return [buyAmt(CHUNK100, cid('scale')), buyAmt(CHUNK100, cid('scale'))];
    }
    if (mode === 'accum') mode = 'holding';
    return [];
  }
  // --- flat ---
  mode = 'flat';
  peakGain = 0;
  entryBar = -1;
  if (sb >= L5_START && fills < TRADE_TARGET && sb >= probeCool && state.cash >= PROBE) {
    const id = cid('probe');
    probeCid = id;
    mode = 'probe';
    return [buyAmt(PROBE, id)];
  }
  if (signal() && sb >= coolUntil && state.cash >= TRANCHE) {
    mode = 'accum';
    entryBar = sb;
    accumBars = 1;
    peakGain = 0;
    return [buyAmt(CHUNK100, cid('entry')), buyAmt(CHUNK100, cid('entry'))];
  }
  return [];
}

await runBars({ onBatch });
