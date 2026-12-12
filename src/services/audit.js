import mongoose from 'mongoose';
import { AuditLog } from '../models/index.js';
import { unavailable } from '../errors.js';

/** A save that cannot get through is refused after this long, rather than retried for two minutes. */
const TX_LIMIT_MS = 8_000;

/** Writes one audit entry. Inside a transaction, pass its session so both succeed or fail together. */
export async function audit(user, action, fields = {}, session = null) {
  await AuditLog.create([{ actorId: user?._id, actorRole: user?.role ?? 'SYSTEM', action, ...fields }], { session });
}

/**
 * Runs work in a transaction and returns its result. MongoDB repeats it whenever another save holds
 * the same record. If the API died mid-save, that hold lasts up to a minute: longer than a browser
 * waits, so this stops and says so.
 */
export async function inTx(work, limitMs = TX_LIMIT_MS) {
  let result;
  let isRetry = false;
  const deadline = Date.now() + limitMs;
  await mongoose.connection.transaction(async (session) => {
    if (isRetry && Date.now() >= deadline) throw unavailable('BUSY'); // not a database error, so never repeated
    isRetry = true;
    result = await work(session);
  });
  return result;
}
