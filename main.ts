// BTC Ledger v6: Pure-Causal Exact-BigInt Mirror + Multi-Horizon Z & Dual Kaufman ER +
// 48-Bar Structural Breakout + Risk-Parity Broad Diversification / Rotation Concentration +
// Time-Confirmed 3-Stage House-Money Pyramiding + Portfolio-Exposure-Aware Trailing Stop.
// Speaks agent-fun/btc-ledger/v1 on stdin/stdout (erasable TypeScript, Node 22, zero external dependencies).

const PBTC = 1_000_000_000_000n;
const FEE_KEEP = 9970n;
const BPS = 10_000n;
const STEP_MS = 15 * 60_000;
const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
const HOLD = '{"action":"hold"}';

type PendingOrder = { asset: string; side: 'buy' | 'sell'; amount: bigint; step: number };

interface AssetState {
  closes: number[];
  logRets: number[];
  emaFast: number;
  emaMed: number;
  emaSlow: number;
  vol: number;
  peakSinceEntry: number;
  entryPrice: number;
  entryStep: number;
  stage: number; // 0 = flat, 1 = probe, 2 = confirmed, 3 = full
  cooldownUntil: number;
  lossStops: number;
  lastLossStep: number;
  upStreak: number;
  lastZ: number;
  lastER: number;
  lastStrength: number;
  lastUptrend: boolean;
  lastBreakout48: boolean;
  lastBreakout20: boolean;
  lastR1: number;
  lastRet16: number;
  lastUpperWick: number;
}

const qty = new Map<string, bigint>(ASSETS.map(a => [a, 0n]));
const latest = new Map<string, bigint>();
const st = new Map<string, AssetState>();
let btc = PBTC;
let pending: PendingOrder[] = [];
let peakEq = PBTC;
let keepNum = 1n;
let keepDen = 1n;
let filledTrades = 0;
let firstT = -1;
let curStepT = -1;
let stepIdx = -1;
let globalLossStep = -100;
let globalLossCount = 0;

function valPbtc(q: bigint, p: bigint): bigint {
  return (q * p) / PBTC;
}
function afterFee(x: bigint): bigint {
  return (x * FEE_KEEP) / BPS;
}

function totalEquity(): bigint {
  let e = btc;
  for (const [a, q] of qty) {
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

function worstDD(): number {
  return keepDen > 0n ? Number(keepDen - keepNum) / Number(keepDen) : 0;
}

function settleAssetPending(asset: string, openB: bigint): void {
  const nextPending: PendingOrder[] = [];
  for (const p of pending) {
    if (p.asset === asset && p.step === stepIdx - 1) {
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * PBTC) / openB;
        if (q > 0n) {
          btc -= p.amount;
          const prevQ = qty.get(asset) ?? 0n;
          qty.set(asset, prevQ + q);
          filledTrades++;
          const s = st.get(asset);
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
              s.stage = Math.min(3, s.stage + 1);
            }
          }
        }
      } else {
        const curQ = qty.get(asset) ?? 0n;
        const sq = p.amount >= curQ ? curQ : p.amount;
        if (sq > 0n) {
          const proceeds = afterFee(valPbtc(sq, openB));
          qty.set(asset, curQ - sq);
          btc += proceeds;
          filledTrades++;
          const s = st.get(asset);
          if (s && curQ - sq === 0n) {
            if (s.entryPrice > 0 && Number(openB) < s.entryPrice * 1.004) {
              s.lossStops++;
              s.lastLossStep = stepIdx;
              globalLossCount = (stepIdx - globalLossStep <= 64) ? globalLossCount + 1 : 1;
              globalLossStep = stepIdx;
            } else if (s.entryPrice > 0 && Number(openB) > s.entryPrice * 1.018) {
              s.lossStops = Math.max(0, s.lossStops - 1);
              globalLossCount = Math.max(0, globalLossCount - 1);
            }
            s.entryPrice = 0;
            s.peakSinceEntry = 0;
            s.stage = 0;
          }
        }
      }
    } else if (p.step >= stepIdx - 1) {
      nextPending.push(p);
    }
  }
  pending = nextPending;
}

function getOrCreate(asset: string, closeN: number): AssetState {
  let s = st.get(asset);
  if (!s) {
    s = {
      closes: [],
      logRets: [],
      emaFast: closeN,
      emaMed: closeN,
      emaSlow: closeN,
      vol: asset === 'ETH' ? 0.0030 : asset === 'SOL' ? 0.0037 : 0.0046,
      peakSinceEntry: 0,
      entryPrice: 0,
      entryStep: -1,
      stage: 0,
      cooldownUntil: -1,
      lossStops: 0,
      lastLossStep: -100,
      upStreak: 0,
      lastZ: 0,
      lastER: 0,
      lastStrength: 0,
      lastUptrend: false,
      lastBreakout48: false,
      lastBreakout20: false,
      lastR1: 0,
      lastRet16: 0,
      lastUpperWick: 0,
    };
    st.set(asset, s);
  }
  return s;
}

function updateStats(asset: string, s: AssetState, closeN: number, highN: number): void {
  const n = s.closes.length;
  const r1 = n >= 1 ? Math.log(closeN / s.closes[n - 1]) : 0;
  s.closes.push(closeN);
  s.logRets.push(r1);
  s.lastR1 = r1;
  s.lastUpperWick = closeN > 0 ? Math.max(0, (highN - closeN) / closeN) : 0;

  if (n === 0) {
    s.emaFast = closeN;
    s.emaMed = closeN;
    s.emaSlow = closeN;
  } else {
    s.emaFast += (2 / 9) * (closeN - s.emaFast);   // span 8 (2.0h)
    s.emaMed += (2 / 19) * (closeN - s.emaMed);    // span 18 (4.5h)
    s.emaSlow += (2 / 37) * (closeN - s.emaSlow);  // span 36 (9.0h)
    s.vol = Math.sqrt(0.93 * s.vol * s.vol + 0.07 * r1 * r1);
  }

  const len = s.closes.length;
  const sig = Math.max(0.0025, s.vol);
  const w1 = Math.min(8, len - 1);
  const w2 = Math.min(16, len - 1);
  const w3 = Math.min(32, len - 1);
  const ret8 = w1 > 0 ? Math.log(closeN / s.closes[len - 1 - w1]) : 0;
  const ret16 = w2 > 0 ? Math.log(closeN / s.closes[len - 1 - w2]) : 0;
  const ret32 = w3 > 0 ? Math.log(closeN / s.closes[len - 1 - w3]) : 0;

  const z8 = w1 > 0 ? ret8 / (sig * Math.sqrt(w1)) : 0;
  const z16 = w2 > 0 ? ret16 / (sig * Math.sqrt(w2)) : 0;
  const z32 = w3 > 0 ? ret32 / (sig * Math.sqrt(w3)) : 0;
  s.lastZ = 0.25 * z8 + 0.45 * z16 + 0.30 * z32;
  s.lastRet16 = ret16;

  // Dual-scale Kaufman Efficiency Ratio (3h + 6h)
  let sumAbs12 = 0;
  const e12 = Math.max(1, len - 12);
  for (let i = e12; i < len; i++) sumAbs12 += Math.abs(s.logRets[i]);
  const ret12 = len > 12 ? Math.log(closeN / s.closes[len - 13]) : ret8;
  const er12 = sumAbs12 > 1e-9 ? Math.abs(ret12) / sumAbs12 : 0;

  let sumAbs24 = 0;
  const e24 = Math.max(1, len - 24);
  for (let i = e24; i < len; i++) sumAbs24 += Math.abs(s.logRets[i]);
  const ret24 = len > 24 ? Math.log(closeN / s.closes[len - 25]) : ret16;
  const er24 = sumAbs24 > 1e-9 ? Math.abs(ret24) / sumAbs24 : 0;
  s.lastER = 0.55 * er12 + 0.45 * er24;

  // 48-bar (12h) and 20-bar (5h) Donchian breakout highs
  let hi48 = 0;
  let hi20 = 0;
  const s48 = Math.max(0, len - 49);
  const s20 = Math.max(0, len - 21);
  for (let i = s48; i < len - 1; i++) {
    const v = s.closes[i];
    if (v > hi48) hi48 = v;
    if (i >= s20 && v > hi20) hi20 = v;
  }
  s.lastBreakout48 = len >= 16 && closeN >= hi48 * 0.997;
  s.lastBreakout20 = len >= 14 && closeN >= hi20 * 0.997;

  // Noise-resistant trend confirmation
  s.lastUptrend = s.emaFast > s.emaMed && closeN > s.emaSlow && closeN > s.emaFast * 0.997;
  if (s.lastUptrend) s.upStreak++;
  else s.upStreak = 0;

  // Risk-adjusted strength minus fee drag (naturally prefers cleaner lower-vol moves!)
  s.lastStrength = s.lastZ * (0.50 + 0.90 * s.lastER) - (0.006 / (sig * 4.0));

  const heldQ = qty.get(asset) ?? 0n;
  if (heldQ > 0n && closeN > s.peakSinceEntry) {
    s.peakSinceEntry = closeN;
  }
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
  for (const [a, q] of qty) {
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

// Time-confirmed house-money status across currently held positions
function portfolioHouseMoney(eq: bigint): {
  anyHeld: boolean;
  stage2Ready: boolean;
  stage3Ready: boolean;
} {
  let anyHeld = false;
  let stage2Ready = false;
  let stage3Ready = false;
  let weightedGain = 0;
  let maxHoldBars = 0;
  for (const a of ASSETS) {
    const q = qty.get(a) ?? 0n;
    if (q <= 0n) continue;
    anyHeld = true;
    const sa = st.get(a);
    const pB = latest.get(a);
    if (!sa || !pB || sa.entryPrice <= 0) continue;
    const g = (Number(pB) - sa.entryPrice) / sa.entryPrice;
    const hb = stepIdx - sa.entryStep;
    if (hb > maxHoldBars) maxHoldBars = hb;
    if (hb >= 4 && g >= 0.011) stage2Ready = true;
    if (hb >= 10 && g >= 0.022) stage3Ready = true;
    const w = eq > 0n ? Number(valPbtc(q, pB)) / Number(eq) : 0;
    weightedGain += w * g;
  }
  if (maxHoldBars >= 4 && weightedGain >= 0.005) stage2Ready = true;
  if (maxHoldBars >= 10 && weightedGain >= 0.012) stage3Ready = true;
  return { anyHeld, stage2Ready, stage3Ready };
}

function submitBuy(asset: string, targetPct: number): string {
  const eq = totalEquity();
  const avail = freeBtcConservative();
  if (eq <= 0n || avail <= 0n) return HOLD;
  let maxPct = Number((avail * 100n) / eq);
  const hasUnsettledOther = pending.some(p => p.step === stepIdx - 1 && p.asset !== asset);
  if (hasUnsettledOther && maxPct > 20) maxPct -= 1;
  let pct = Math.min(100, Math.min(targetPct, Math.floor(maxPct)));
  while (pct >= 20 && (eq * BigInt(pct)) / 100n > avail) pct--;
  if (pct < 20) return HOLD;
  const want = (eq * BigInt(pct)) / 100n;
  pending.push({ asset, side: 'buy', amount: want, step: stepIdx });
  return `{"action":"buy","pct":${pct}}`;
}

function submitSell(asset: string, targetPct: number, closeB: bigint): string {
  const curQ = qty.get(asset) ?? 0n;
  let selling = 0n;
  for (const p of pending) if (p.side === 'sell' && p.asset === asset) selling += p.amount;
  const left = curQ - selling;
  if (left <= 0n) return HOLD;
  const eq = totalEquity();
  const pct = Math.max(20, Math.min(100, Math.round(targetPct)));
  const want = (eq * BigInt(pct)) / 100n;
  const q = (want * PBTC) / closeB;
  if (q === 0n) return HOLD;
  pending.push({ asset, side: 'sell', amount: q >= left ? left : q, step: stepIdx });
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
    typeof close !== 'string'
  ) {
    return HOLD;
  }

  const oB = BigInt(open);
  const cB = BigInt(close);
  const closeN = Number(close);
  const highN = Number(high);

  if (firstT < 0) firstT = t;
  if (t !== curStepT) {
    if (curStepT >= 0) {
      pending = pending.filter(p => p.step >= stepIdx);
      updateDrawdown(totalEquity());
    }
    curStepT = t;
    stepIdx = Math.round((t - firstT) / STEP_MS);
  }

  settleAssetPending(asset, oB);
  latest.set(asset, cB);

  const s = getOrCreate(asset, closeN);
  updateStats(asset, s, closeN, highN);

  const remainingSteps = 287 - stepIdx;
  if (remainingSteps <= 0) return HOLD;

  const heldQ = qty.get(asset) ?? 0n;
  const eq = totalEquity();
  const posVal = heldQ > 0n ? valPbtc(heldQ, cB) : 0n;
  const posWeight = eq > 0n ? Number(posVal) / Number(eq) : 0;
  const deployed = totalDeployedWeight(eq);
  const sig = Math.max(0.0025, s.vol);

  // Cross-asset breadth & relative strength ranking
  let upCount = 0;
  let boCount = 0;
  let bestOtherStrength = -99;
  for (const a of ASSETS) {
    const sa = st.get(a);
    if (!sa) continue;
    if (sa.lastUptrend && sa.lastZ > 1.0) upCount++;
    if (sa.lastUptrend && sa.lastBreakout48 && sa.lastZ > 1.55) boCount++;
    if (a !== asset && sa.lastStrength > bestOtherStrength) bestOtherStrength = sa.lastStrength;
  }

  // --- Qualifying Bar Guarantee (if 0 filled trades by step 282, do one minimal 20% ETH probe) ---
  if (filledTrades === 0 && stepIdx >= 282 && stepIdx <= 286) {
    const hasPendingBuy = pending.some(p => p.side === 'buy');
    if (heldQ === 0n && !hasPendingBuy && asset === 'ETH' && stepIdx <= 285) return submitBuy(asset, 20);
    if (heldQ > 0n) return submitSell(asset, 100, cB);
  }

  // --- EXIT LOGIC (Correlated-Exposure-Aware Trailing Stop + Fail-Fast + Winner Lock) ---
  if (heldQ > 0n) {
    const ddFromPeak = s.peakSinceEntry > 0 ? (s.peakSinceEntry - closeN) / s.peakSinceEntry : 0;
    const gainFromEntry = s.entryPrice > 0 ? (closeN - s.entryPrice) / s.entryPrice : 0;
    const peakGain = s.entryPrice > 0 ? (s.peakSinceEntry - s.entryPrice) / s.entryPrice : 0;
    const holdBars = stepIdx - s.entryStep;

    // Effective portfolio exposure accounts for cross-asset correlation (0.60-0.78) when multiple assets are held!
    const effExp = Math.max(posWeight, deployed * 0.85);
    const strongMom = s.emaFast > s.emaMed && closeN > s.emaSlow && s.lastZ > 0.25;
    const targetPortDD = strongMom ? 0.022 : 0.014;
    const rawTrail = targetPortDD / Math.max(0.42, effExp);
    const trailFloor = strongMom ? Math.max(0.019, sig * 4.6) : Math.max(0.013, sig * 3.4);
    const trailCap = strongMom ? 0.042 : 0.028;
    const trailStop = Math.min(trailCap, Math.max(trailFloor, rawTrail));

    // Fail-fast stop on fresh probes
    const failStopLim = s.stage <= 1
      ? Math.min(0.0185, Math.max(0.012, sig * 3.5))
      : Math.min(0.0175, Math.max(0.011, sig * 3.1));
    const failStop = gainFromEntry < -failStopLim;

    // Winner protection: once a position peaked >= +3.0%, lock out negative reversal
    const winProtect = peakGain >= 0.030 && gainFromEntry < 0.004;

    // Single-bar crash shock exit
    const crashBar = s.lastR1 < -Math.max(0.018, sig * 4.1);

    // Structural trend breakdown
    const trendBroken = holdBars >= 5 && s.emaFast < s.emaMed && closeN < s.emaSlow && s.lastZ < -0.25;

    if (ddFromPeak >= trailStop || failStop || winProtect || crashBar || trendBroken) {
      s.cooldownUntil = stepIdx + (gainFromEntry < 0 ? 12 : 5);
      return submitSell(asset, 100, cB);
    }

    // Rotate out of a stalling laggard into a clearly surging breakout leader
    if (holdBars >= 6 && s.lastZ < 0.20 && bestOtherStrength > s.lastStrength + 1.8 && bestOtherStrength > 2.0) {
      s.cooldownUntil = stepIdx + 6;
      return submitSell(asset, 100, cB);
    }
  }

  // --- ENTRY & TIME-CONFIRMED 3-STAGE HOUSE-MONEY PYRAMIDING ---
  if (stepIdx < 16 || remainingSteps < 8) return HOLD;
  if (stepIdx < s.cooldownUntil) return HOLD;

  const recentLosses = (stepIdx - s.lastLossStep <= 48) ? s.lossStops : 0;
  const recentGlobalLoss = (stepIdx - globalLossStep <= 36) ? globalLossCount : 0;
  const lossPen = Math.min(1.05, recentLosses * 0.35 + recentGlobalLoss * 0.20);

  const broadSeason = upCount >= 2 || boCount >= 2;
  const breadthBonus = broadSeason ? 0.16 : 0;

  // Anti-spike & upper-wick exhaustion filter
  const spikeCap = Math.max(0.015, sig * 3.2);
  if (s.lastR1 > spikeCap) return HOLD;
  if (s.lastR1 > 0.006 && s.lastUpperWick > Math.max(0.014, sig * 3.2)) return HOLD;

  const { anyHeld, stage2Ready, stage3Ready } = portfolioHouseMoney(eq);

  // Portfolio-level time-confirmed house-money budget:
  // - Stage 1 (probe): max 42% total exposure across ALL assets!
  // - Stage 2 (held >= 4 bars & in profit >= +1.1%): unlock 72% total!
  // - Stage 3 (held >= 10 bars & in profit >= +2.2%): unlock 100% total!
  let portCap = 0.42;
  if (stage3Ready) portCap = 1.00;
  else if (stage2Ready) portCap = 0.72;

  const portRoom = portCap - deployed;
  if (portRoom < 0.20) return HOLD;

  const isLeader = s.lastStrength >= bestOtherStrength - 0.15;
  const volProbe = Math.min(1.12, Math.max(0.78, 0.0034 / sig));

  // In broadSeason, cap any single asset by inverse volatility so ETH+SOL diversify and RAY can't hog 98%!
  // In single-asset rotation (!broadSeason), allow the sole leader to reach 96%!
  const singleAssetCap = broadSeason
    ? Math.min(0.68, Math.max(0.42, 0.56 * (0.0034 / sig)))
    : 0.96;

  let targetWeight = 0;

  if (heldQ === 0n) {
    // --- NEW POSITION ENTRY ---
    const zMin = 1.92 + lossPen - breadthBonus;
    const erMin = 0.39 + Math.min(0.10, recentLosses * 0.04) - (broadSeason ? 0.03 : 0);
    const ret16Min = Math.max(0.015, sig * 4.0 * (1.35 + lossPen * 0.30 - breadthBonus * 0.35));

    const validEntry =
      s.lastUptrend &&
      s.upStreak >= 3 &&
      s.lastZ >= zMin &&
      s.lastER >= erMin &&
      s.lastRet16 >= ret16Min &&
      s.lastBreakout48;

    if (!validEntry) return HOLD;

    if (!anyHeld) {
      if (!isLeader && bestOtherStrength > s.lastStrength + 0.35) return HOLD;
      targetWeight = Math.min(0.40, 0.35 * volProbe);
    } else {
      // Diversify into #2 confirmed breakout asset once Stage 2/3 unlocked!
      targetWeight = Math.min(singleAssetCap, Math.min(0.42, (isLeader ? 0.40 : 0.34) * volProbe));
    }
  } else {
    // --- TIME-CONFIRMED PYRAMIDING INTO EXISTING WINNER ---
    const gainFromEntry = s.entryPrice > 0 ? (closeN - s.entryPrice) / s.entryPrice : 0;
    const holdBars = stepIdx - s.entryStep;
    const validAdd =
      s.lastUptrend &&
      s.lastZ >= 1.25 &&
      s.lastER >= 0.33 &&
      s.lastBreakout20;

    if (!validAdd) return HOLD;

    if (posWeight < 0.52 && holdBars >= 4 && gainFromEntry >= 0.011) {
      targetWeight = Math.min(singleAssetCap, broadSeason && !isLeader ? 0.52 : 0.68);
    } else if (posWeight >= 0.48 && holdBars >= 10 && gainFromEntry >= 0.022) {
      targetWeight = Math.min(singleAssetCap, isLeader ? 0.96 : 0.62);
    } else {
      return HOLD;
    }
  }

  // Drawdown throttle
  if (worstDD() > 0.025) targetWeight *= 0.85;
  if (currentDD() > 0.016) return HOLD;

  const desiredAdd = Math.min(targetWeight - posWeight, portRoom);
  const needPct = Math.round(desiredAdd * 100);
  if (needPct >= 20) {
    return submitBuy(asset, needPct);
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
