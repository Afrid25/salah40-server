// Wipes test data: every child, mentor, record and log. Only Admins are kept. This cannot be undone.
// Usage: npm run reset-data                        (a test database)
//        npm run reset-data -- --i-understand      (the production database)
import 'dotenv/config';
import { createInterface } from 'node:readline/promises';
import mongoose from 'mongoose';
import { loadConfig } from '../src/config.js';
import { connect } from '../src/db.js';
import { refusal, resetData } from '../src/services/reset.js';

const config = loadConfig();
const isProduction = config.NODE_ENV === 'production';
const understood = process.argv.includes('--i-understand');
const terminal = createInterface({ input: process.stdin, output: process.stdout });
try {
  await connect(config.MONGODB_URI);
  const database = mongoose.connection.name;
  const check = (typed) => {
    const reason = refusal({ isProduction, understood, database, typed });
    if (reason) throw new Error(reason);
  };
  check(database); // refuse before asking anything
  const typed = await terminal.question(`This deletes everything in "${database}" except the Admins. Type the database name to go on: `);
  check(typed.trim());
  const { admins } = await resetData();
  console.info(`Wiped. Admins kept: ${admins}.`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  terminal.close();
  await mongoose.disconnect();
}
