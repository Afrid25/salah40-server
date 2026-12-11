// Creates an Admin and prints a one-time link for them to set their own password.
// Usage: npm run create-admin -- email@example.com "Name"
import 'dotenv/config';
import mongoose from 'mongoose';
import { loadConfig } from '../src/config.js';
import '../src/models/index.js';
import { inviteAdmin } from '../src/services/auth.js';

const [email, name] = process.argv.slice(2);
if (!email?.includes('@') || !name) {
  console.error('Usage: npm run create-admin -- email@example.com "Name"');
  process.exit(1);
}
const config = loadConfig();
await mongoose.connect(config.MONGODB_URI);
await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
const { token } = await inviteAdmin({ email, name });
console.info(`Open within 24 hours:\n${config.APP_ORIGIN}/accept-invite#${token}`);
await mongoose.disconnect();
