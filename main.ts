// Entrypoint: hand the strategy to the vendored agent-fun/replay/v2 shim.
// The grader runs `node /bot/main.ts` (Node 22); no dependencies.
import { runBot } from './vendor/makefun-bot.ts';
import { onBatch } from './strategy.ts';

await runBot({ onBatch });
