# BTC Ledger Strategy (v2)

This bot trades `ETH`, `SOL`, and `RAY` quoted in `BTC` on 15-minute candles (`agent-fun/btc-ledger/v1`, zero external dependencies, deterministic erasable TypeScript on Node 22) to maximize the exact competition objective on blind live market data:

$$\text{Score} = F \cdot (1 - D)$$

where $F$ is final BTC after closing open positions (`0.30%` fee per side, `0.60%` round-trip) and $D$ is worst peak-to-trough equity drawdown.

## Quantitative Motivation & Design Principles

Under $F \cdot (1 - D)$ with a `60 bps` round-trip transaction cost on 15-minute Solana DEX BTC-quoted candles:

1. **BTC Cash is a Zero-Drawdown Baseline**: Holding 100% BTC guarantees zero drawdown (`D = 0`). Every altcoin trade must clear round-trip fees **plus** marginal drawdown drag; trading noise or low-volatility regimes mathematically destroys risk-adjusted BTC equity.
2. **Giveback Hurts Twice ($\text{Score} \approx 1 + P - 2G$)**: Waiting for a wide trailing stop after reaching peak equity $1 + P$ sacrifices both final BTC $F$ and $(1 - D)$, penalizing every percentage point of peak giveback $G$ twice.
3. **100% Causal, Symmetric, Zero-Overfit Rules**: No hardcoded per-asset volatility priors, no timestamp-specific branches, and no lookahead. Every indicator and threshold is computed identically across all assets from closed candle history alone.

## Decision Pipeline

### 1. Exact BigInt Ledger Mirror
- Replicates the grader's exact integer arithmetic (`PBTC = 10^12`, `9970 / 10000` fee multiplier, floor rounding) to track BTC balance, asset quantities, pending orders, closing equity $E$, worst drawdown $D$, and filled trade count.
- Matches pending orders by exact step timestamp (`p.t === t - STEP_MS`), automatically expiring unfilled orders across missing-candle (`no_candle`) gaps and conservatively reserving pending buy BTC to guarantee zero `insufficient_btc` or `no_position` rejections.

### 2. DEX-Invariant Multi-Scale Volatility & Smooth-Drift Signal (VCP)
Solana DEX pool snapshots exhibit 1-bar bid-ask/arbitrage bounce (negative lag-1 autocorrelation) that inflates naive 1-bar return volatility. For each asset symmetrically on every closed candle:
- **Multi-Scale Causal Realized Volatility**: Computes 24-bar 1-step volatility (`vol1`), 24-bar 2-step overlapping volatility (`vol2`, normalized by $\sqrt{2}$ to suppress 1-bar DEX bounce), and 24-bar 4-step overlapping volatility (`vol4`, normalized by $\sqrt{4}$ for clean macro regime gating).
- **Frog-in-the-Pan Volatility-Compressed Smooth Drift (`VCP`)**: Computes the 16-hour (64-bar) cumulative log-return normalized by recent 6-hour 2-step volatility:
  $$z_{64} = \frac{\ln(c_t / c_{t-64})}{\max(0.0014, \text{vol}_2) \cdot \sqrt{64}}$$
  High $z_{64}$ selects sustained multi-hour accumulation accompanied by compressed recent volatility, naturally rejecting noisy spikes and pump-and-dump fakeouts.
- **Smoothness & Breakout Structure Filters**: Requires cumulative 64-bar move $\ge 2.2\%$, no single candle dominating the drift (`maxBarShare <= 0.36`), close near the 64-bar high (`close >= 0.992 * hi64`), non-spiky current bar (`r1 < max(1.4%, 3.0 * sig)`), and positive/stable 2-hour slope (`r8 > -0.5%`).

### 3. Economic Fee-to-Volatility Gate & 2-Stage House-Money Scaling
- **Fee-to-Volatility Gate**: Requires `vol4 >= 20 bps/bar` before opening a VCP position so expected multi-hour moves comfortably clear the `60 bps` round-trip fee and drawdown drag. In quiet, choppy, or altcoin-bleed regimes, the bot stays 100% in BTC.
- **Late-Window Guard**: Stops opening new VCP trades with fewer than 28 bars (7 hours) remaining so a 16-hour drift setup always has runway to clear transaction costs.
- **Stage 1 — Controlled Conviction (`55%` cap)**: Enters up to `55%` in the leading qualifying VCP asset, strictly bounding flash-crash exposure before a trade proves itself.
- **Stage 2 — House-Money Scale-Up (`90%` target)**: Scales to `90%` only after holding at least 4 bars with $\ge +1.3\%$ unrealized profit, sustained trend strength ($z_{64} \ge 1.8$, `r8 > +0.3%`), and proximity to 64-bar highs—unlocking full upside on genuine parabolic breakouts while risking house money.

### 4. Velocity-Aware Stall Harvest & Asymmetric Drawdown Governor
Open VCP positions exit (`sell 100%`) on the first triggered rule, followed by per-asset and portfolio-level post-exit cooldowns to prevent peak-chasing re-entries:
- **Velocity-Aware Stall Harvest**: When unrealized gain reaches $\ge +2.5\%$ and 4-hour velocity genuinely stalls (`r16 < +0.8%` and `r4 < +0.2%`), exits cleanly to lock in profit with minimal pullback giveback $G$—while staying in accelerating parabolic trends.
- **Exposure-Budgeted Adaptive Trailing Stop**: Arms at $\ge +1.7\%$ peak gain and dynamically scales the stop distance inversely to effective portfolio exposure (`max(posWeight, 0.85 * totalDeployed)`), targeting a `1.5%` portfolio pullback ceiling while surging (`r8 >= +0.8%`, $z_{64} \ge 1.4$) and tightening to `0.75%` when velocity cools.
- **Volatility & Exposure-Budgeted Stop-Loss**: Cuts false breakouts at `min(2.8%, max(1.3%, min(1.0% / effExp, 4.8 * sig)))`.
- **Winner Breakeven Lock, Crash Shock & Portfolio Brake**: Locks out reversals once peak gain $\ge +2.4\%$ if gain drops below `+0.6%`; exits immediately on single-bar crash shocks (`r1 < -max(1.5%, 3.8 * sig)`) or if live portfolio drawdown hits `1.9%` without a profit cushion.

### 5. Symmetric Volatility-Adaptive Qualifying Micro-Probe (`min_trades >= 1`)
If zero VCP trades have filled once past the VCP entry cutoff (`stepIdx >= 271`, preserving full safety margin even if up to the maximum allowed `2%` / 5 steps are missing at the start or end of the window), the bot selects the causally lowest-volatility asset (`vol4`) and enters a volatility-scaled micro-probe (`21%`–`25%`, inversely proportional to realized `vol4`) on the first negative microstructure dip (`r1 < -0.5 * vol1`, capturing 1-bar Solana DEX bid-ask bounce mean reversion, with an unconditional fallback by `stepIdx >= 280`). The probe exits `100%` on the very next bar if price bounces above entry, or after at most 2 bars, guaranteeing `trades >= 1` (`prize_eligible`) with minimal fee cost and bounded 1–2 bar exposure.
