import 'dotenv/config';
import mongoose from 'mongoose';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { buildIndexes, connect } from './db.js';
import { tryCatchUp } from './services/daily.js';

const config = loadConfig();
await connect(config.MONGODB_URI);
await buildIndexes();
if (config.ADMIN_EMAILS.length === 0) console.warn('ADMIN_EMAILS is empty, so nobody can sign in as an Admin.');

await tryCatchUp(config);

const server = createApp({ config })
  .listen(config.PORT, () => console.info(`Salah40 API on port ${config.PORT}`));

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    server.close(async () => { await mongoose.disconnect(); process.exit(0); });
  });
}
