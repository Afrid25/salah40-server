import mongoose from 'mongoose';
import { z } from 'zod';
import { Account, User, MentorAuthorization } from '../models/index.js';
import { CHILD_EMAIL_DOMAIN } from '../domain/rules.js';
import { badRequest, conflict } from '../errors.js';
import { audit, inTx } from './audit.js';

const schema = z.strictObject({ email: z.email().max(200).transform((v) => v.toLowerCase()), name: z.string().trim().min(1).max(100) });

/** Before BetterAuth, accounts lived in these collections. */
const legacy = (name) => mongoose.connection.collection(name);

/**
 * Makes the owner of this Google address an Admin. Run from the server only, and safe to repeat.
 * An Admin from before BetterAuth keeps the same id, so their history stays theirs.
 */
export async function setAdmin(input) {
  const parsed = schema.safeParse({ ...input, email: input.email?.trim() });
  if (!parsed.success) throw badRequest('INVALID_INPUT', parsed.error.issues.map((i) => i.path.join('.')));
  const { email, name } = parsed.data;
  if (email.endsWith(CHILD_EMAIL_DOMAIN)) throw conflict('EMAIL_IN_USE');
  return inTx(async (tx) => {
    const existing = await User.findOne({ email }).session(tx);
    const older = await legacy('users').find({ loginId: email }, { session: tx }).toArray();
    const isMentor = await MentorAuthorization.exists({ email }).session(tx);
    if (isMentor || (existing && existing.role !== 'ADMIN') || older.some((u) => u.role !== 'ADMIN')) throw conflict('EMAIL_IN_USE');

    const _id = existing?._id ?? older[0]?._id ?? new mongoose.Types.ObjectId();
    const user = await User.findOneAndUpdate(
      { _id }, { $set: { email, name, role: 'ADMIN', status: 'ACTIVE', emailVerified: true } },
      { session: tx, upsert: true, returnDocument: 'after', setDefaultsOnInsert: true, runValidators: true },
    );
    await Account.deleteMany({ userId: _id, providerId: 'credential' }, { session: tx });
    const oldIds = older.map((u) => u._id);
    await legacy('users').deleteMany({ _id: { $in: oldIds } }, { session: tx });
    await legacy('sessions').deleteMany({ userId: { $in: oldIds } }, { session: tx });
    const before = older.length > 0 ? 'CONVERTED' : 'CREATED';
    const outcome = existing ? 'UPDATED' : before;
    await audit(null, 'ADMIN_SET', { targetId: user.id, details: { outcome } }, tx);
    return { user, outcome };
  });
}
