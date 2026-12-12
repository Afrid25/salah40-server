// Makes someone in ADMIN_EMAILS an Admin, and asks for a password. Run it again to reset the password.
// Usage: npm run set-admin -- email@example.com "Name"
import 'dotenv/config';
import { emitKeypressEvents } from 'node:readline';
import mongoose from 'mongoose';
import { loadConfig } from '../src/config.js';
import { buildIndexes, connect } from '../src/db.js';
import { setAdmin } from '../src/services/admins.js';
import { MIN_PASSWORD } from '../src/services/childLogins.js';

const REASONS = {
  EMAIL_IN_USE: 'That email belongs to a mentor or a child, so it cannot be an Admin.',
  NOT_IN_ADMIN_EMAILS: 'That email is not in ADMIN_EMAILS. Add it to .env first.',
  INVALID_INPUT: `Usage: npm run set-admin -- email@example.com "Name". A password needs at least ${MIN_PASSWORD} characters.`,
};

/** Reads a line without showing it. */
function askHidden(question) {
  return new Promise((resolve, reject) => {
    let typed = '';
    const { stdin } = process;
    const finish = (act) => { stdin.off('keypress', onKey).setRawMode(false).pause(); process.stdout.write('\n'); act(); };
    function onKey(text, key) {
      if (key.ctrl && key.name === 'c') finish(() => reject(new Error('Cancelled')));
      else if (key.name === 'return' || key.name === 'enter') finish(() => resolve(typed));
      else if (key.name === 'backspace') typed = typed.slice(0, -1);
      else if (text && !key.ctrl && !key.meta) typed += text;
    }
    process.stdout.write(question);
    emitKeypressEvents(stdin);
    stdin.setRawMode(true).on('keypress', onKey).resume();
  });
}

async function askPassword() {
  if (!process.stdin.isTTY) {
    console.info('This terminal cannot hide a password, so none was set. Use PowerShell to set one.');
    return undefined;
  }
  const password = await askHidden('Password (hidden; press Enter to leave it as it is): ');
  if (!password) return undefined;
  if (await askHidden('The same password again: ') !== password) throw new Error('The two passwords are different. Nothing was changed.');
  return password;
}

const [email, name] = process.argv.slice(2);
const config = loadConfig();
try {
  const password = await askPassword();
  await connect(config.MONGODB_URI);
  await buildIndexes();
  const { outcome } = await setAdmin({ email, name, password }, config);
  console.info(`Admin ${outcome.toLowerCase()}${password ? ', with a new password' : ''}. Sign in at ${config.APP_ORIGIN}/admin/login`);
} catch (error) {
  console.error(REASONS[error.code] ?? error.message);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
