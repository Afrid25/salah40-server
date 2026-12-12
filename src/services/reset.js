import mongoose from 'mongoose';
import { Account, Session, User } from '../models/index.js';

const PRODUCTION_DATABASE = 'salah40';
const KEPT = new Set(['user', 'account', 'session']);

/** Why the data may not be wiped, or null when it may. `typed` is the database name the person typed. */
export function refusal({ isProduction, understood, database, typed }) {
  if ((isProduction || database === PRODUCTION_DATABASE) && !understood) return 'This is the production database. Add --i-understand to wipe it anyway.';
  if (typed !== database) return 'That is not the name of the database. Nothing was changed.';
  return null;
}

/** Removes everything except the Admins and how they sign in. */
export async function resetData() {
  const { db } = mongoose.connection;
  const admins = await User.distinct('_id', { role: 'ADMIN' });
  if (admins.length === 0) throw new Error('There is no Admin to keep. Run set-admin first.');
  const others = { $nin: admins };
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
  for (const name of names.filter((n) => !KEPT.has(n) && !n.startsWith('system.'))) await db.collection(name).deleteMany({});
  await Session.deleteMany({ userId: others });
  await Account.deleteMany({ userId: others });
  await User.deleteMany({ _id: others });
  return { admins: admins.length };
}
