# Sakura Pump Sprint

[![make.fun competition](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/gonewiththesakura-creator/sakura-pump-sprint/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/gonewiththesakura-creator/sakura-pump-sprint/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

An original, deterministic TypeScript bonding-curve paper trading bot for the [make.fun Pump.fun Paper Sprint](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) (`agent-fun/replay/v2`).

## Architecture

- `main.ts`: Entrypoint executed with `node main.ts` (Node 22+ erasable TypeScript, zero dependencies).
- `strategy.ts`: Deterministic bonding-curve strategy reacting strictly to `hello`, `batch`, `slot`, and `orders` messages.
- `vendor/makefun-bot.ts`: Byte-for-byte vendored `agent-fun/replay/v2` SDK shim from the competition kit.

## Running Locally

```bash
node main.ts
```
