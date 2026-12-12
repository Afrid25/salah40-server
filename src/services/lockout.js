import { APIError } from 'better-auth/api';
import { User, SignInLock } from '../models/index.js';
import { sha256 } from '../crypto.js';
import { audit } from './audit.js';

const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60_000;
const DUPLICATE_KEY = 11000;

const normalize = (login) => login.trim().toLowerCase();
const keyOf = (login) => sha256(normalize(login));

/** Counts an attempt and returns the state before it. One atomic step, so parallel guesses cannot slip past. */
async function count(key, now) {
  const isActive = { $gt: ['$expiresAt', now] };
  const isLocked = { $and: [isActive, { $gte: ['$failures', MAX_FAILURES] }] };
  const until = new Date(now.getTime() + LOCK_MS);
  return SignInLock.collection.findOneAndUpdate({ key }, [{ $set: {
    failures: { $cond: [isLocked, '$failures', { $cond: [isActive, { $add: ['$failures', 1] }, 1] }] },
    expiresAt: { $cond: [isLocked, '$expiresAt', until] },
  } }], { upsert: true, returnDocument: 'before' });
}

/** Before the password is checked. A success clears the count again. */
export async function assertNotLocked(login, now = new Date()) {
  if (typeof login !== 'string') return; // BetterAuth refuses it
  const key = keyOf(login);
  const before = await count(key, now).catch((error) => {
    if (error.code !== DUPLICATE_KEY) throw error; // two first attempts at once
    return count(key, now);
  });
  if (before && before.failures >= MAX_FAILURES && before.expiresAt > now) throw new APIError('TOO_MANY_REQUESTS', { code: 'LOCKED_OUT' });
}

/** After the attempt. `error` is what BetterAuth answered, if it refused. */
export async function settle(login, error) {
  if (typeof login !== 'string') return;
  const key = keyOf(login);
  if (!error) await SignInLock.deleteOne({ key });
  else if (error.body?.code !== 'LOCKED_OUT' && await SignInLock.exists({ key, failures: MAX_FAILURES })) {
    const user = await User.findOne({ $or: [{ username: normalize(login) }, { email: normalize(login) }] });
    if (user) await audit(user, 'SIGN_IN_LOCKED', { outcome: 'REFUSED', targetId: user.id });
  }
}

export const clearLock = (login, session = null) => SignInLock.deleteOne({ key: keyOf(login) }, { session });
