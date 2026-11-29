import { runCli, watchLoop } from '../src/watch.js';

await runCli('watch', (options) => watchLoop(options));
