# paper-snip

A Solana trading bot that trades paper money on a replay of pump.fun bonding-curve events
(agent-fun/replay/v2), built for the make.fun bounty
[Pump.fun Bot Sprint: Make Bot And Win](https://make.fun/c/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed) — bounty page: https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.

[![make.fun](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/c/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/lewismarilyn177-spec/pumpbot-sprint/rank.svg)](https://make.fun/c/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/lewismarilyn177-spec/pumpbot-sprint/reward.svg)](https://make.fun/c/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

## How it trades

The replay charges curve fees on both sides of every round trip plus a tx fee per order, so
raw trade count is a tax and only early entries on fresh curves are worth paying for.

- **Snipe book** — buy 0.02 SOL into a curve within 5 slots of its create, only while at most
  one wallet has bought it, only when the creator has not farmed the launch, and only in a
  0.3–3 SOL real-reserve band. Exit on a 30-slot hold limit, a trailing net-flow stop, or
  curve completion.
- **Probe book** — the run must round-trip ≥0.01 SOL on each of 20 coins. After half the
  nominal window, one cheap 0.011-SOL probe per batch tops the worked-coin count up to 24 on
  liquid untouched curves.

Deterministic by construction: the batch stream is the only input (no clock, no randomness),
so the two graded executions produce identical action logs.

## Run

```
node main.ts   # Node 22.18+; reads the harness stream on stdin, replies on stdout
```

- `main.ts` — entrypoint (grader runs `node /bot/main.ts`)
- `strategy.ts` — decision logic and `CONFIG`
- `vendor/agentfun-bot.ts` — the kit's wire-protocol shim (vendored, unchanged)

Measured on the kit's dev window with the kit's own grader: net −0.0153 SOL, 29 coins with
round trips ≥ 0.01 SOL (guardrail bar 20), max drawdown 0.0015 (bar 0.5), net −0.0303 SOL at
2× fees, byte-for-byte reproducible across runs.

MIT licensed. Wallet claim: `.makefun/owner.json`.
