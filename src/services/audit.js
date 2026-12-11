import mongoose from 'mongoose';
import { AuditLog } from '../models/index.js';

/** Writes one audit entry. Inside a transaction, pass its session so both succeed or fail together. */
export async function audit(user, action, fields = {}, session = null) {
  await AuditLog.create([{ actorId: user?._id, actorRole: user?.role ?? 'SYSTEM', action, ...fields }], { session });
}

/** Runs work in a transaction and returns its result. */
export async function inTx(work) {
  let result;
  await mongoose.connection.transaction(async (session) => { result = await work(session); });
  return result;
}
