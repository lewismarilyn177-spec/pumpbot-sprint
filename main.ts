// paper-snip entrypoint. The grader runs `node /bot/main.ts`; the wire protocol lives in
// vendor/agentfun-bot.ts and the decision logic in strategy.ts.
import { runBot } from './vendor/agentfun-bot.ts';
import { createBot, CONFIG } from './strategy.ts';

await runBot(createBot(CONFIG));
