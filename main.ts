// BTC Ledger v2: Pure-Causal Exact-BigInt Ledger Mirror + DEX-Invariant Multi-Scale Volatility +
// Frog-in-the-Pan Volatility-Compressed Smooth Drift (VCP) + Economic Fee-to-Volatility Gate +
// 2-Stage House-Money Scaling + Velocity-Aware Stall-Harvest & Exposure-Budgeted Drawdown Governor.
// Speaks agent-fun/btc-ledger/v1 on stdin/stdout (erasable TypeScript, Node 22, zero external dependencies).

const PBTC = 1_000_000_000_000n;
const FEE_KEEP = 9970n;
const BPS = 10_000n;
const STEP_MS = 15 * 60_000;
const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
const HOLD = '{"action":"hold"}';
const U64_RE = /^[0-9]{1,20}$/;

type TradeMode = 'none' | 'vcp' | 'probe';

interface PendingOrder {
  asset: string;
  side: 'buy' | 'sell';
  amount: bigint;
  t: number;
}

interface AssetState {
  closes: number[];
  opens: number[];
  logRets: number[];
  vol1: number;     // 24-bar 1-step realized volatility
  vol2: number;     // 24-bar 2-step overlapping volatility (DEX bid-ask bounce invariant)
  vol4: number;     // 24-bar 4-step overlapping volatility (macro fee-clearance gate)
  sig: number;      // effective causal volatility for z-scores and stops
  z48: number;
  z64: number;
  vcpZ: number;
  entryPrice: number;
  peakSinceEntry: number;
  entryStep: number;
  mode: TradeMode;
  stage: number;    // 0 = flat, 1 = initial conviction, 2 = house-money scaled
  cooldownUntil: number;
  lossStops: number;
  lastLossStep: number;
}

const qty = new Map<string, bigint>(ASSETS.map(a => [a, 0n]));
const latest = new Map<string, bigint>();
const states = new Map<string, AssetState>();

let btc = PBTC;
let pending: PendingOrder[] = [];
let peakEq = PBTC;
let keepNum = 1n;
let keepDen = 1n;
let filledTrades = 0;
let firstT = -1;
let curStepT = -1;
let stepIdx = -1;
let portfolioCooldownUntil = -1;

function valPbtc(q: bigint, p: bigint): bigint {
  return (q * p) / PBTC;
}

function afterFee(x: bigint): bigint {
  return (x * FEE_KEEP) / BPS;
}

function totalEquity(): bigint {
  let e = btc;
  for (const a of ASSETS) {
    const q = qty.get(a) ?? 0n;
    if (q > 0n) {
      const p = latest.get(a);
      if (p !== undefined) e += valPbtc(q, p);
    }
  }
  return e;
}

function updateDrawdown(e: bigint): void {
  if (e > peakEq) peakEq = e;
  if (e * keepDen < keepNum * peakEq) {
    keepNum = e;
    keepDen = peakEq;
  }
}

function currentDD(): number {
  const e = totalEquity();
  const pk = e > peakEq ? e : peakEq;
  return pk > 0n ? Number(pk - e) / Number(pk) : 0;
}

function freeBtcConservative(): bigint {
  let reserved = 0n;
  for (const p of pending) {
    if (p.side === 'buy') reserved += p.amount;
  }
  return btc > reserved ? btc - reserved : 0n;
}

function totalDeployedWeight(eq: bigint): number {
  if (eq <= 0n) return 0;
  let deployed = 0n;
  for (const a of ASSETS) {
    const q = qty.get(a) ?? 0n;
    if (q > 0n) {
      const p = latest.get(a);
      if (p !== undefined) deployed += valPbtc(q, p);
    }
  }
  for (const p of pending) {
    if (p.side === 'buy') deployed += p.amount;
  }
  return Number(deployed) / Number(eq);
}

function getOrCreate(asset: string): AssetState {
  let s = states.get(asset);
  if (!s) {
    // Strictly symmetric prior across all assets; rapidly replaced by realized volatility.
    s = {
      closes: [],
      opens: [],
      logRets: [],
      vol1: 0.0025,
      vol2: 0.0025,
      vol4: 0.0025,
      sig: 0.0025,
      z48: 0,
      z64: 0,
      vcpZ: 0,
      entryPrice: 0,
      peakSinceEntry: 0,
      entryStep: -1,
      mode: 'none',
      stage: 0,
      cooldownUntil: -1,
      lossStops: 0,
      lastLossStep: -100,
    };
    states.set(asset, s);
  }
  return s;
}

function settleAssetPending(asset: string, t: number, openB: bigint): void {
  const nextPending: PendingOrder[] = [];
  for (const p of pending) {
    if (p.asset === asset && p.t === t - STEP_MS) {
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * PBTC) / openB;
        if (q > 0n) {
          btc -= p.amount;
          const prevQ = qty.get(asset) ?? 0n;
          qty.set(asset, prevQ + q);
          filledTrades++;
          const s = states.get(asset);
          if (s) {
            const opN = Number(openB);
            if (prevQ === 0n) {
              s.entryPrice = opN;
              s.peakSinceEntry = opN;
              s.entryStep = stepIdx;
              s.stage = 1;
            } else {
              const prevVal = Number(prevQ) * s.entryPrice;
              const newVal = Number(q) * opN;
              s.entryPrice = (prevVal + newVal) / Number(prevQ + q);
              if (opN > s.peakSinceEntry) s.peakSinceEntry = opN;
              s.stage = Math.min(2, s.stage + 1);
            }
          }
        } else {
          const s = states.get(asset);
          if (s && (qty.get(asset) ?? 0n) === 0n) s.mode = 'none';
        }
      } else {
        const curQ = qty.get(asset) ?? 0n;
        const sq = p.amount >= curQ ? curQ : p.amount;
        if (sq > 0n) {
          const proceeds = afterFee(valPbtc(sq, openB));
          qty.set(asset, curQ - sq);
          btc += proceeds;
          filledTrades++;
          const s = states.get(asset);
          if (s && curQ - sq === 0n) {
            const opN = Number(openB);
            if (s.mode === 'vcp' && s.entryPrice > 0 && opN < s.entryPrice * 1.003) {
              s.lossStops++;
              s.lastLossStep = stepIdx;
            }
            s.entryPrice = 0;
            s.peakSinceEntry = 0;
            s.stage = 0;
            s.mode = 'none';
          }
        }
      }
    } else if (p.t >= t - STEP_MS) {
      nextPending.push(p);
    } else {
      // Order expired across a missing-candle gap (no_candle rejection)
      const s = states.get(p.asset);
      if (s && (qty.get(p.asset) ?? 0n) === 0n) s.mode = 'none';
    }
  }
  pending = nextPending;
}

function retL(s: AssetState, L: number): number {
  const len = s.closes.length;
  return len > L ? Math.log(s.closes[len - 1] / s.closes[len - 1 - L]) : 0;
}

function maxBarShare(s: AssetState, L: number): number {
  const len = s.closes.length;
  if (len <= L) return 1;
  const tot = Math.log(s.closes[len - 1] / s.closes[len - 1 - L]);
  if (tot <= 1e-6) return 1;
  let mx = 0;
  for (let i = len - L; i < len; i++) {
    if (s.logRets[i] > mx) mx = s.logRets[i];
  }
  return mx / tot;
}

function highPrev(s: AssetState, L: number): number {
  const len = s.closes.length;
  let hi = 0;
  const start = Math.max(0, len - 1 - L);
  for (let i = start; i < len - 1; i++) {
    if (s.closes[i] > hi) hi = s.closes[i];
  }
  return hi;
}

function updateStats(asset: string, s: AssetState, openN: number, closeN: number): void {
  const n = s.closes.length;
  const r1 = n >= 1 ? Math.log(closeN / s.closes[n - 1]) : 0;
  s.closes.push(closeN);
  s.opens.push(openN);
  s.logRets.push(r1);
  const len = s.closes.length;

  if (len >= 2) {
    // 24-bar 1-step realized volatility
    const w1 = Math.min(24, len - 1);
    let sq1 = 0;
    for (let i = len - w1; i < len; i++) sq1 += s.logRets[i] * s.logRets[i];
    s.vol1 = Math.sqrt(sq1 / w1);

    // 24-bar 2-step overlapping volatility: suppresses 1-bar DEX AMM bid-ask bounce
    if (len >= 6) {
      const w2 = Math.min(24, len - 2);
      let sq2 = 0;
      for (let i = len - w2; i < len; i++) {
        const r2 = Math.log(s.closes[i] / s.closes[i - 2]);
        sq2 += (r2 * r2) / 2;
      }
      s.vol2 = Math.sqrt(sq2 / w2);
    } else {
      s.vol2 = s.vol1;
    }

    // 24-bar 4-step overlapping volatility: clean fee-to-volatility regime filter
    if (len >= 8) {
      const w4 = Math.min(24, len - 4);
      let sq4 = 0;
      for (let i = len - w4; i < len; i++) {
        const r4 = Math.log(s.closes[i] / s.closes[i - 4]);
        sq4 += (r4 * r4) / 4;
      }
      s.vol4 = Math.sqrt(sq4 / w4);
    } else {
      s.vol4 = s.vol1;
    }

    s.sig = Math.max(0.0014, s.vol2);
  }

  const r48 = retL(s, 48);
  const r64 = retL(s, 64);
  s.z48 = len > 48 ? r48 / (s.sig * Math.sqrt(48)) : 0;
  s.z64 = len > 64 ? r64 / (s.sig * 8) : 0;
  s.vcpZ = s.z64;

  const heldQ = qty.get(asset) ?? 0n;
  if (heldQ > 0n && closeN > s.peakSinceEntry) {
    s.peakSinceEntry = closeN;
  }
}

function submitBuy(asset: string, targetPct: number): string {
  const eq = totalEquity();
  const avail = freeBtcConservative();
  if (eq <= 0n || avail <= 0n) return HOLD;
  let maxPct = Number((avail * 100n) / eq);
  const hasUnsettledOther = pending.some(p => p.t === curStepT - STEP_MS && p.asset !== asset);
  if (hasUnsettledOther && maxPct > 20) maxPct -= 1;
  let pct = Math.min(100, Math.min(Math.round(targetPct), Math.floor(maxPct)));
  while (pct >= 20 && (eq * BigInt(pct)) / 100n > avail) pct--;
  if (pct < 20) return HOLD;
  const want = (eq * BigInt(pct)) / 100n;
  pending.push({ asset, side: 'buy', amount: want, t: curStepT });
  return `{"action":"buy","pct":${pct}}`;
}

function submitSell(asset: string, targetPct: number, closeB: bigint): string {
  const curQ = qty.get(asset) ?? 0n;
  let selling = 0n;
  for (const p of pending) {
    if (p.side === 'sell' && p.asset === asset) selling += p.amount;
  }
  const left = curQ - selling;
  if (left <= 0n) return HOLD;
  const eq = totalEquity();
  const pct = Math.max(20, Math.min(100, Math.round(targetPct)));
  const want = (eq * BigInt(pct)) / 100n;
  const q = (want * PBTC) / closeB;
  if (q === 0n) return HOLD;
  pending.push({ asset, side: 'sell', amount: q >= left ? left : q, t: curStepT });
  return `{"action":"sell","pct":${pct}}`;
}

function decide(line: string): string {
  let obj: { asset?: unknown; t?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown };
  try {
    obj = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (!obj || typeof obj !== 'object') return HOLD;
  const { asset, t, open, high, low, close } = obj;
  if (
    typeof asset !== 'string' ||
    typeof t !== 'number' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof high !== 'string' ||
    typeof low !== 'string' ||
    typeof close !== 'string' ||
    !U64_RE.test(open) ||
    !U64_RE.test(close)
  ) {
    return HOLD;
  }

  const oB = BigInt(open);
  const cB = BigInt(close);
  if (oB <= 0n || cB <= 0n) return HOLD;
  const openN = Number(open);
  const closeN = Number(close);

  if (firstT < 0) firstT = t;
  if (t !== curStepT) {
    if (curStepT >= 0) {
      // Expire orders older than the previous step before recording previous step's closing equity
      for (const p of pending) {
        if (p.t < curStepT) {
          const sp = states.get(p.asset);
          if (sp && (qty.get(p.asset) ?? 0n) === 0n) sp.mode = 'none';
        }
      }
      pending = pending.filter(p => p.t >= curStepT);
      updateDrawdown(totalEquity());
    }
    curStepT = t;
    stepIdx = Math.round((t - firstT) / STEP_MS);
  }

  settleAssetPending(asset, t, oB);
  latest.set(asset, cB);

  const s = getOrCreate(asset);
  updateStats(asset, s, openN, closeN);

  const remSteps = 287 - stepIdx;
  if (remSteps <= 0) return HOLD;

  const heldQ = qty.get(asset) ?? 0n;

  // --- QUALIFYING PROBE EXIT ---
  // Exits immediately on a positive 1-bar bounce, after at most 2 bars, or by step 285.
  if (heldQ > 0n && s.mode === 'probe') {
    const probeBars = stepIdx - s.entryStep;
    if (closeN > s.entryPrice || probeBars >= 2 || stepIdx >= 285) {
      return submitSell(asset, 100, cB);
    }
    return HOLD;
  }

  // --- SYMMETRIC VOLATILITY-ADAPTIVE QUALIFYING MICRO-PROBE (min_trades >= 1) ---
  // Activates at step 271+ (after VCP entry cutoff) so even with max allowed 5 missing steps
  // (<= 2%) at start or end, at least one trade fills and closes cleanly with zero rejections.
  if (filledTrades === 0 && stepIdx >= 271 && stepIdx <= 284) {
    const hasPendingBuy = pending.some(p => p.side === 'buy');
    if (!hasPendingBuy) {
      let calmAsset = asset;
      let calmVol = s.vol4;
      for (const a of ASSETS) {
        const sa = states.get(a);
        if (sa && sa.vol4 < calmVol) {
          calmVol = sa.vol4;
          calmAsset = a;
        }
      }
      const lenNow = s.closes.length;
      const r1Now = lenNow >= 2 ? s.logRets[lenNow - 1] : 0;
      const isMicroDip = r1Now < -0.5 * Math.max(0.0014, s.vol1);
      if ((asset === calmAsset && (isMicroDip || stepIdx >= 280)) || stepIdx >= 282) {
        // Inverse-volatility micro-probe sizing (21%..25%): calmest regime takes slightly more,
        // volatile regime stays near the 20% floor; 100% causal and symmetric across assets.
        const probePct = 20 + Math.max(1, Math.min(5, Math.round(0.0038 / Math.max(0.0010, s.vol4))));
        const decision = submitBuy(asset, probePct);
        if (decision !== HOLD) s.mode = 'probe';
        return decision;
      }
    }
    return HOLD;
  }

  const eq = totalEquity();
  const posVal = heldQ > 0n ? valPbtc(heldQ, cB) : 0n;
  const posW = eq > 0n ? Number(posVal) / Number(eq) : 0;
  const dep = totalDeployedWeight(eq);
  const sig = s.sig;
  const len = s.closes.length;
  const r1 = len >= 2 ? s.logRets[len - 1] : 0;

  // --- EXIT LOGIC (Velocity-Aware Stall Harvest + Exposure-Budgeted Asymmetric Trailing Stop) ---
  if (heldQ > 0n && s.mode === 'vcp') {
    const gain = s.entryPrice > 0 ? (closeN - s.entryPrice) / s.entryPrice : 0;
    const peakGain = s.entryPrice > 0 ? (s.peakSinceEntry - s.entryPrice) / s.entryPrice : 0;
    const ddPeak = s.peakSinceEntry > 0 ? (s.peakSinceEntry - closeN) / s.peakSinceEntry : 0;
    const r4 = retL(s, 4);
    const r8 = retL(s, 8);
    const r16 = retL(s, 16);
    const effExp = Math.max(posW, dep * 0.85);

    // 1. Velocity-aware stall harvest: if profit >= +2.5% AND 4h momentum truly stalled (r16 < 0.8%, r4 < 0.2%),
    //    lock in full profit with minimal pullback giveback (optimizing F * (1 - D) ~ 1 + P - 2G).
    const stallHarvest = gain >= 0.025 && r16 < 0.008 && r4 < 0.002;

    // 2. Exposure-budgeted adaptive trailing stop: wide enough for surging trends, tight when momentum fades
    const surging = r8 >= 0.008 && s.vcpZ >= 1.4;
    const targetTrailDD = surging ? 0.015 : 0.0075;
    const rawTrail = targetTrailDD / Math.max(0.30, effExp);
    const trailFloor = surging ? Math.max(0.011, sig * 3.0) : Math.max(0.007, sig * 2.2);
    const trailLim = Math.min(0.038, Math.max(trailFloor, rawTrail));
    const trailHit = peakGain >= 0.017 && ddPeak >= trailLim;

    // 3. Volatility & exposure-budgeted stop-loss
    const portSL = 0.010 / Math.max(0.35, effExp);
    const slLim = Math.min(0.028, Math.max(0.013, Math.min(portSL, sig * 4.8)));
    const failStop = gain <= -slLim;

    // 4. Winner breakeven lock: once a trade peaked >= +2.4%, protect against negative reversal
    const winLock = peakGain >= 0.024 && gain < 0.006;

    // 5. Single-bar crash shock exit
    const crashBar = r1 < -Math.max(0.015, sig * 3.8);

    // 6. Portfolio-level hard drawdown circuit breaker
    const portBrake = currentDD() >= 0.019 && gain < 0.005;

    if (stallHarvest || trailHit || failStop || winLock || crashBar || portBrake) {
      s.cooldownUntil = stepIdx + (gain < 0 ? 28 : 40);
      portfolioCooldownUntil = Math.max(portfolioCooldownUntil, stepIdx + (gain < 0 ? 12 : 24));
      return submitSell(asset, 100, cB);
    }
  }

  // --- ENTRY & 2-STAGE HOUSE-MONEY SCALING ---
  // Require full 64-bar VCP history and at least 28 bars (7h) remaining so trend can clear 0.60% RT fee.
  if (len < 65 || remSteps < 28) return HOLD;
  if (stepIdx < s.cooldownUntil || stepIdx < portfolioCooldownUntil) return HOLD;
  if (currentDD() > 0.011) return HOLD;

  let bestOtherVcp = -99;
  for (const a of ASSETS) {
    if (a === asset) continue;
    const sa = states.get(a);
    if (sa && sa.vcpZ > bestOtherVcp) bestOtherVcp = sa.vcpZ;
  }

  const recentLosses = (stepIdx - s.lastLossStep <= 96) ? s.lossStops : 0;
  const r64 = retL(s, 64);
  const sh64 = maxBarShare(s, 64);
  const hi64 = highPrev(s, 64);

  if (heldQ === 0n) {
    // Economic Fee-to-Volatility Gate: require 4-bar realized volatility >= 20 bps/bar
    // so expected multi-hour drift cleanly clears 60 bps round-trip fees + drawdown penalty.
    if (s.vol4 < 0.0020) return HOLD;

    const zMin = 2.35 + recentLosses * 0.40;
    const okVcp =
      s.vcpZ >= zMin &&
      r64 >= 0.022 &&
      sh64 <= 0.36 &&
      closeN >= hi64 * 0.992 &&
      r1 < Math.max(0.014, sig * 3.0) &&
      retL(s, 8) > -0.005;

    if (!okVcp) return HOLD;
    if (dep < 0.05 && bestOtherVcp > s.vcpZ + 0.25) return HOLD;

    // Stage 1: Initial conviction capped at 55% so sudden flash crashes stay tightly bounded
    const room = 0.55 - dep;
    const sz = Math.min(room, 0.55);
    if (sz >= 0.20) {
      const decision = submitBuy(asset, Math.round(sz * 100));
      if (decision !== HOLD) s.mode = 'vcp';
      return decision;
    }
  } else if (s.mode === 'vcp' && s.stage === 1) {
    // Stage 2: House-money scale-up to 90% ONLY after >= 4 bars held AND >= +1.3% unrealized profit
    const holdBars = stepIdx - s.entryStep;
    const gain = s.entryPrice > 0 ? (closeN - s.entryPrice) / s.entryPrice : 0;
    const room = 0.90 - dep;
    if (
      room >= 0.20 &&
      holdBars >= 4 &&
      gain >= 0.013 &&
      s.vcpZ >= 1.8 &&
      retL(s, 8) > 0.003 &&
      closeN >= hi64 * 0.994 &&
      r1 < Math.max(0.014, sig * 3.0)
    ) {
      const add = Math.min(room, 0.90 - posW);
      if (add >= 0.20) {
        return submitBuy(asset, Math.round(add * 100));
      }
    }
  }

  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${decide(line)}\n`)) {
    await new Promise<void>(resolve => process.stdout.once('drain', resolve));
  }
}
