// Sakura Pump Sprint: deterministic Pump.fun bonding-curve paper trading bot
// speaking agent-fun/replay/v2 via ./vendor/makefun-bot.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_CONFIG } from './strategy.ts';

await runBot(createStrategy(DEFAULT_CONFIG));
