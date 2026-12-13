// Entrypoint for the Pump.fun 6h free paper replay bot.
// The grader runs `node /bot/main.ts`; each batch from the hello
// handshake onward is judged by the strategy in strategy.ts, which
// returns the orders for that slot. The SDK shim in vendor/ is the
// kit's sdk/ts/makefun-bot.ts, vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
