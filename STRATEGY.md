# BTC Ledger Strategy

This bot trades `ETH`, `SOL`, and `RAY` quoted in `BTC` over 15-minute candles (`agent-fun/btc-ledger/v1`, zero external dependencies, deterministic TypeScript on Node 22) to maximize the exact competition objective:

$$\text{Score} = F \cdot (1 - D)$$

where $F$ is final BTC after closing open positions (with 0.30% fee per side, 0.60% round-trip) and $D$ is worst equity drawdown from peak.

## Core Design Principles

Because $F \cdot (1 - D)$ penalizes every drawdown from peak **twice** (reducing both $F$ and $1 - D$) while 0.60% round-trip fees punish frequent trading and Solana DEX 15-minute candles exhibit negative lag-1 autocorrelation, the strategy prioritizes:

1. **Stay in BTC cash during chop and downtrends** to preserve `~1.000 BTC` and keep $D$ near zero.
2. **Risk small initially, pyramid only with time-confirmed house money** so false breakouts cause minimal drawdown while sustained multi-hour rallies scale smoothly to full deployment.
3. **Protect peak equity asymmetrically** with correlated-exposure-aware trailing stops.

## Decision Pipeline

### 1. Exact BigInt Ledger Mirror
- Mirrors the grader's exact integer arithmetic (`PBTC = 10^12`, `9970 / 10000` post-fee multiplier, floor rounding) to track BTC balance, positions, pending orders, equity $E$, and worst drawdown $D$.
- Conservatively reserves BTC for pending buys across all assets and cleans up unfilled orders across missing-candle gaps (`no_candle`), preventing `insufficient_btc` or `no_position` rejections.

### 2. Noise-Resistant Signal Stack
For each asset on every closed candle:
- **Multi-scale EMAs**: Fast (8 bars / 2h), Medium (18 bars / 4.5h), and Slow (36 bars / 9h) smooth out 15-minute DEX microstructure noise. Uptrend requires `emaFast > emaMed`, `close > emaSlow`, and `close > 0.997 * emaFast` sustained for at least 3 consecutive bars (`upStreak >= 3`).
- **EWMA Volatility & Multi-Horizon Momentum ($Z$)**: Blended volatility-normalized log returns over 8, 16, and 32 bars (`0.25 * z8 + 0.45 * z16 + 0.30 * z32`).
- **Dual-Scale Kaufman Efficiency Ratio (ER)**: Weighted average of 12-bar (3h) and 24-bar (6h) directional efficiency (`|net return| / sum(|bar returns|)`) to distinguish clean trends from choppy whipsaws.
- **48-Bar Structural Donchian Breakout**: Initial entry requires closing near or above the 12-hour high (`close >= 0.997 * hi48`), eliminating bear-market dead-cat bounces.
- **Anti-Spike & Exhaustion Filter**: Blocks entries immediately after extreme single-bar spikes (`r1 > max(1.5%, 3.2 * sigma)`) or large upper rejection wicks to avoid buying into immediate lag-1 mean reversion.

### 3. Time-Confirmed 3-Stage House-Money Pyramiding
Because `ETH`, `SOL`, and `RAY` are highly correlated (0.49–0.78), portfolio-level exposure is gated by realized/unrealized trade proof:
- **Stage 1 (Initial Probe — max 42% total portfolio exposure)**: Enters ~30–40% in the highest risk-adjusted strength breakout leader only when all trend, $Z$, ER, return-over-fee, and 48-bar breakout gates pass. A failed probe stopped at ~1.5% costs `< 0.7%` portfolio drawdown.
- **Stage 2 (Confirmed Winner — unlocks 72% total exposure)**: Unlocked only after an open position has been held at least 4 bars (1h) with `>= +1.1%` unrealized gain (or `>= +0.5%` portfolio unrealized gain).
- **Stage 3 (Full House-Money Conviction — unlocks 100% total exposure)**: Unlocked only after at least 10 bars (2.5h) with `>= +2.2%` asset gain (or `>= +1.2%` portfolio unrealized gain), preventing short blow-off fakeouts from scaling to full size at the top.

### 4. Regime-Adaptive Diversification vs. Concentration
- **Broad Alt-Season (`>= 2` assets in confirmed uptrend/breakout)**: Enforces inverse-volatility single-asset caps (`42%–68%` based on realized $\sigma$) so capital diversifies across top leaders rather than concentrating 98% in the highest-volatility token, reducing portfolio drawdown $D$.
- **Single-Asset Rotation**: When only one asset is breaking out, allows that lone leader to scale up to `96%` across Stages 1–3.
- **Adaptive Loss Throttling**: Decaying per-asset and portfolio-level loss counters temporarily tighten entry hurdles after recent stop-outs (decaying after 36–48 bars so late-window rallies remain catchable).

### 5. Drawdown-Optimal Exit System
Open positions exit (`sell 100%`) on the first triggered risk rule:
- **Correlated-Exposure-Aware Trailing Stop**: Computes effective portfolio exposure `max(posWeight, 0.85 * totalDeployed)` and targets a tight portfolio pullback ceiling (`2.2%` while momentum is strong, tightening to `1.4%` when momentum fades), bounded by volatility floors/caps so normal trend pullbacks do not cause premature shakeouts while macro reversals lock in peak equity.
- **Fail-Fast Probe Stop**: Cuts losing fresh probes around `-1.2%` to `-1.85%` before drawdowns compound.
- **Winner Protection**: Once a position has peaked `>= +3.0%` above blended entry, exits if unrealized profit falls below `+0.4%`.
- **Crash Shock, Breakdown & Rotation**: Exits on single-bar crash shocks (`r1 < -max(1.8%, 4.1 * sigma)`), confirmed structural breakdown (`emaFast < emaMed`, `close < emaSlow`, `Z < -0.25`), or when a stalling laggard (`Z < 0.20`) trails a strongly breaking-out peer.

### 6. Qualifying Bar Guarantee
If zero trades have filled by step 282 of the 288-step window (e.g., an unbroken 3-day bear market where staying 100% BTC was optimal), the bot executes a single minimal 20% `ETH` buy and exits on the next bar, satisfying `min_trades >= 1` with ~0.12% fee cost and a single 15-minute bar of market exposure.
