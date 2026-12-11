// For an Admin who lost both their phone and their recovery codes. Only someone with access
// to this server can run it, and the link still needs the Admin's password.
// Usage: npm run recover-admin -- email@example.com
import 'dotenv/config';
import mongoose from 'mongoose';
import { loadConfig } from '../src/config.js';
import { User } from '../src/models/index.js';
import { issueMfaRecovery } from '../src/services/auth.js';

const config = loadConfig();
await mongoose.connect(config.MONGODB_URI);
const admin = await User.findOne({ loginId: process.argv[2]?.toLowerCase(), role: 'ADMIN' });
if (admin) {
  const token = await issueMfaRecovery(null, admin, 'Issued on the server');
  console.info(`Open within 24 hours:\n${config.APP_ORIGIN}/recover#${token}`);
} else {
  console.error('No Admin has that email. Usage: npm run recover-admin -- email@example.com');
  process.exitCode = 1;
}
await mongoose.disconnect();
