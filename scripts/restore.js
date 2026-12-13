// Puts a backup made by `npm run backup` into a database, for disaster recovery.
//   RESTORE_MONGODB_URI=<connection string> npm run restore -- <backup folder> --confirm <database name> [--replace]
// Refused unless --confirm repeats the target database's name. Refused if that database already holds
// data, unless --replace is given, which empties each collection in the backup first.
import mongoose from 'mongoose';
import { restore } from '../src/backup.js';
import { buildIndexes, connect } from '../src/db.js';

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const from = args.find((a, i) => !a.startsWith('--') && !['--confirm'].includes(args[i - 1]));
const uri = process.env.RESTORE_MONGODB_URI;
if (!uri || !from) {
  console.error('Usage: RESTORE_MONGODB_URI=<connection string> npm run restore -- <backup folder> --confirm <database name> [--replace]');
  process.exit(1);
}
const RULES = /^(Refused|The connection string|[a-zA-Z]+: restored)/;
try {
  const { database, counts } = await restore({ uri, from, confirm: option('--confirm'), replace: args.includes('--replace') });
  await connect(uri);
  await buildIndexes();
  await mongoose.disconnect();
  console.info(`Restored ${Object.values(counts).reduce((a, b) => a + b, 0)} documents into "${database}" and rebuilt the indexes.`);
  for (const [name, n] of Object.entries(counts)) console.info(`  ${name.padEnd(22)} ${n}`);
} catch (error) {
  console.error(RULES.test(error.message) ? error.message : `Restore failed: ${error.name}${error.code ? ` (${error.code})` : ''}`);
  process.exit(1);
}
