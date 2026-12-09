# Strategy

Concentrated, fee-aware trend following across ETH, SOL and RAY quoted in
BTC over the 288 fifteen-minute candles. The score is final BTC times
one minus the worst drawdown, and every trade costs 0.3% with a 20%
minimum size, so the bot trades rarely and holds one asset at a time.

## Signals (per asset, from closes only)

- EMA 12 (~3h) versus EMA 48 (~12h): trend direction and gap.
- Momentum over 24 bars (6h) and 48–96 bars (12–24h).
- A combined score: `mom24 + 0.5 * momLong + 2 * (emaFast/emaSlow - 1)`.
- Realised volatility of 15-minute log returns over the last 32 bars.
- Breakout check: close within 0.5% of the 48-bar high.

## Entry

Only the cross-sectional leader may be bought, and only when the trend is
unambiguously up: score above 0.012, 6h momentum above 0.6%, fast EMA
above slow EMA, close above the slow EMA, and near the 48-bar high.
Target exposure is 60% of holdings, rising to 100% when the score
exceeds 0.02, capped at 60%/40% when volatility is elevated. Orders in
flight reserve the book, so no second entry can be decided in the same
step. No new position is opened in the last 16 steps, when there is too
little time left to earn back two fees.

## Exit and drawdown control

- Hard stop at −3.5% from the (averaged) entry price.
- Trailing stop 3.5% below the peak close since entry, and a trend-break
  exit (close and fast EMA below the slow EMA with negative 6h
  momentum); both only after a 24-step minimum hold, to avoid paying
  fees for 15-minute noise.
- Rotation only when another asset's score beats the held asset's by
  more than 0.02 and the held asset has stalled — a switch costs ~0.6%.
- Equity guard: a drawdown over 5% from the equity peak exits and halts
  trading for 48 steps; the peak then resets so the same drawdown cannot
  eject the next position. Entries are likewise paused while already
  more than 4% below the peak in cash.
- After any exit the asset cools down for 32 steps, and the bot makes at
  most 10 trades in the window: in three days, churn is the main cost.

## Bookkeeping and eligibility

The bot simulates its own fills (next candle open, 0.3% fee, orders that
miss their fill candle lapse) to track cash, positions and exposure.
If no trend ever qualifies, it still takes a minimum 20% position late
in the window so the entry has at least one filled trade. Everything is
deterministic: no randomness, no network, Node stdlib only.
