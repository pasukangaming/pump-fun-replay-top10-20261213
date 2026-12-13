# Pump.fun 6h Free Paper Replay — Flow-Surge Micro-Scalp Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/pasukangaming/pump-fun-replay-top10-20261213/rank.svg)](https://make.fun)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/pasukangaming/pump-fun-replay-top10-20261213/reward.svg)](https://make.fun)

A deterministic paper-trading bot for the [Pump.fun 6h Free Paper Replay](https://make.fun)
on make.fun (`u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750`). It trades 10 SOL of
paper money on a 6-hour replay of pump.fun bonding-curve events (`pumpfun-replay/v2`),
ranked by net PnL after fees. No real funds move.

## Strategy: flow-surge micro-scalp

Most fresh pump.fun curves bleed out, so the bot only pays for one narrow situation and
leaves fast in every case — all in `strategy.ts`.

- **Entry (the burst)** — a very young curve (created within 300 slots, 6–40 trades) where
  at least 8 distinct wallets are buying, buys are at least 85% of trades, the price has
  risen 5–15% off its first trade (up, but not already run away), real SOL sits between
  0.3 and 10, and at least 4 of the last 5 trades are buys. One fixed 0.08 SOL ticket,
  never added to, at most once per mint. A creator sell disqualifies the coin outright.
  The 1%-of-real-reserve cap means the 0.08 SOL ticket only lands on coins with at least
  8 SOL of real reserves, and the larger ticket dilutes the flat per-order tx fee.
- **Exits** — first of: +5% take profit, a trailing stop (armed at +3%, 3% below the
  peak), a −3% hard stop, buy flow fading (at least two-thirds of the last 6 trades are
  sells while the trade is not winning), a 250-slot time limit unless the trade is up at
  least 2%, or the creator selling. After any exit the same curve cools off for 600 slots.
  Buys are tracked separately from filled positions until they fill (fills land a couple
  of slots after the decision), so a position is never orphaned without an exit record.
- **Guardrail probes** — if the run falls behind the pace the guardrails need (one new
  coin per 5,000 slots), one tiny 0.01 SOL round trip at a time on the most liquid unseen
  curve builds a floor of 20 distinct coins. Probes are serialised, capped at 40, stop
  once 20 distinct coins are held, and are sold after 20 slots.

Every buy respects the 1%-of-real-reserve size cap, the 5-open-position cap, and the
16-orders-per-batch cap. A sell already in flight is never doubled.

This tune is adapted from our own earlier pump.fun sprint entry, chosen over a diversified
many-small-trades variant that graded about −0.11 SOL on this dev window. A 0.06 SOL
ticket variant graded −0.012 SOL here, so the shipped 0.08 SOL ticket stayed.

## Determinism

No clock, no randomness, no network, no environment reads. Every decision is a pure
function of the batches the harness sends, iterated over insertion-ordered maps, so the
two graded executions produce byte-identical action logs (locally reproduced byte for
byte).

## Layout

- `main.ts` — entrypoint; hands the strategy to the SDK shim.
- `strategy.ts` — the whole strategy (burst entries, exits, probes).
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored byte for byte.
- `LICENSE` — MIT.

## Local grading results (honest)

Kit `grade-local` (process driver) on the frozen dev window:

- Net PnL **+0.0414 SOL** (return +0.41%, 90% interval −0.045 .. +0.152 SOL)
- 60 fills over 30 coins, 30 round trips, win rate 20.0%, max drawdown 0.21%
- Fees 0.0309 SOL curve + 0.0063 SOL tx; at 2x fees net PnL is +0.0040 SOL
- Guardrails met (30 coins with a ≥0.01 SOL round trip, drawdown ok)

Honest caveat: the top 3 coins made 90% of the gains — without them net PnL is −0.04 SOL.
The dev score leans heavily on this window's particular coins, and the final 6h window is
different data, so finishing above 0 SOL there (the prize bar) is far from guaranteed.
Stress test (`grade-local --stress 20`, block-surrogate resamples of the dev window):
median −0.05 SOL, p10 −0.08, p90 +0.01; 16 of 20 resamples lost money and the dev score
sits above 20 of 20. That is the honest picture: shippable and guardrail-passing, but
fragile — the final window may well come out negative.

## License

MIT — see [LICENSE](LICENSE).
