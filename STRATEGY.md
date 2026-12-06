# STRATEGY.md — BTC Ledger bot v2

## Idea
Dip-buy mean-reversion swing trader. 15-minute log-returns on this data are
mean-reverting (lag-1 autocorrelation roughly −0.13 to −0.16 for ETH/SOL), so
the bot buys dips below a short moving average and sells on recovery, instead
of chasing trends. Trend-following loses on this data; buy-and-hold is a
directional gamble. The strategy is fully causal: every decision uses only
candles seen so far, no hardcoded schedule, no practice-window prices.

## Rules
- **Universe:** ETH, SOL, RAY (whatever lines arrive). Max 1 position open
  at a time; each trade is 100% of total holdings.
- **Entry (buy 100%):** close <= SMA(12) of log closes × 0.99 (a dip 1%
  below the 3-hour mean), AND trend filter EMA12(log close) > EMA48(log
  close) — applied only once >= 49 closes exist (before that, trade
  unfiltered) — AND no position open AND no drawdown-guard cooldown active.
- **Exit (sell 100%):** close >= SMA(12) × 1.01 (recovered 1% above the
  mean), OR held >= 48 steps (12 hours).
- **Drawdown guard:** track approximate equity (cash + positions at latest
  close, BigInt). If equity falls below 97% of its peak, sell 100% of every
  held asset at the next opportunity and block new entries for 48 steps.

## Execution / ledger discipline
- Orders fill at the next candle's open, 0.3% fee. The bot mirrors the
  replay exactly: a pending order fills only when the next line for that
  asset arrives exactly 15 minutes after the decision; a later line means
  the order was rejected and the position is unchanged.
- A buy's spend never comes from a sell still waiting to fill: buys are
  only decided when no position is open and no buy is pending, and a hard
  check rejects any buy whose spend exceeds cash minus pending buy spends.
  A full rotation therefore takes two steps (sell fills, then buy).
- All money math is BigInt (spend, qty, equity); floats are used only for
  log-price indicators. Deterministic: no randomness, no clock, no network.

## Parameters
LOOKBACK=12, DIP=0.99, RIP=1.01, FAST_SPAN=12, SLOW_SPAN=48, BUY_PCT=100,
SELL_PCT=100, MAX_HOLD_STEPS=48, MAX_POSITIONS=1, DD_GUARD=0.97,
DD_COOLDOWN_STEPS=48.
