// Vercel's build step: loads every module the API uses, without connecting to the database or
// reading settings, so a broken import fails the deploy instead of the first request.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

await import('../src/app.js');
await import('../src/services/daily.js');
// api/index.js reads settings as it loads, so only its syntax is checked.
execFileSync(process.execPath, ['--check', fileURLToPath(new URL('../api/index.js', import.meta.url))]);
process.stdout.write('API modules load.\n');
