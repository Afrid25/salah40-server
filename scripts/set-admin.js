// Makes someone an Admin. They sign in with that Google account at /admin/login.
// Usage: npm run set-admin -- email@example.com "Name"
import 'dotenv/config';
import mongoose from 'mongoose';
import { loadConfig } from '../src/config.js';
import '../src/models/index.js';
import { setAdmin } from '../src/services/admins.js';

const REASONS = {
  EMAIL_IN_USE: 'That email belongs to a mentor or a child, so it cannot be an Admin.',
  INVALID_INPUT: 'Usage: npm run set-admin -- email@example.com "Name"',
};

const [email, name] = process.argv.slice(2);
const config = loadConfig();
await mongoose.connect(config.MONGODB_URI);
try {
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  const { outcome } = await setAdmin({ email, name });
  console.info(`Admin ${outcome.toLowerCase()}. Sign in with Google at ${config.APP_ORIGIN}/admin/login`);
} catch (error) {
  if (!REASONS[error.code]) throw error;
  console.error(REASONS[error.code]);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
