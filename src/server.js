import mongoose from 'mongoose';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createMailer } from './mailer.js';
import { rollCycles } from './services/cycles.js';

const config = loadConfig();
await mongoose.connect(config.MONGODB_URI);
await Promise.all(Object.values(mongoose.models).map((m) => m.init()));

const roll = () => rollCycles().catch((error) => console.error('Cycle check failed', error));
await roll();
const timer = setInterval(roll, 5 * 60_000);

const server = createApp({ config, mailer: createMailer(config) })
  .listen(config.PORT, () => console.info(`Salah40 API on port ${config.PORT}`));

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    clearInterval(timer);
    server.close(async () => { await mongoose.disconnect(); process.exit(0); });
  });
}
