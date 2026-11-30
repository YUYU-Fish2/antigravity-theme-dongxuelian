import * as nodeModule from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
try { nodeModule.enableCompileCache?.(join(rootDir, '.runtime', 'compile-cache')); } catch {}

const { runCli, watchLoop } = await import('../src/watch.js');
await runCli('watch', (options) => watchLoop(options));
