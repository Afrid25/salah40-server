// Copies every collection of a database to a dated folder. Read only.
//   BACKUP_MONGODB_URI=<connection string> npm run backup [-- --into <folder>]
// The connection string comes from the environment only, so it never lands in the shell's history
// as an argument, and is never printed. Default folder: ./backups (ignored by git).
import { backup } from '../src/backup.js';

const args = process.argv.slice(2);
const into = args.includes('--into') ? args[args.indexOf('--into') + 1] : 'backups';
const uri = process.env.BACKUP_MONGODB_URI;
if (!uri) {
  console.error('Set BACKUP_MONGODB_URI to the database to copy. See docs/OPERATIONS.md in the client.');
  process.exit(1);
}
try {
  const started = Date.now();
  const { folder, counts } = await backup({ uri, into });
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  console.info(`Saved ${total} documents from ${Object.keys(counts).length} collections to ${folder} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  for (const [name, n] of Object.entries(counts)) console.info(`  ${name.padEnd(22)} ${n}`);
} catch (error) {
  // The message may quote the connection string, so only its kind is shown.
  console.error(`Backup failed: ${error.name}${error.code ? ` (${error.code})` : ''}${error.message.startsWith('The connection string') ? `: ${error.message}` : ''}`);
  process.exit(1);
}
