import mongoose from 'mongoose';
import { z } from 'zod';
import { Account, Session, User, MentorAuthorization } from '../models/index.js';
import { hashPassword } from '../crypto.js';
import { CHILD_EMAIL_DOMAIN } from '../domain/rules.js';
import { badRequest, conflict, forbidden } from '../errors.js';
import { audit, inTx } from './audit.js';
import { MAX_PASSWORD, MIN_PASSWORD } from './childLogins.js';
import { clearLock } from './lockout.js';

const schema = z.strictObject({
  email: z.email().max(200).transform((v) => v.toLowerCase()),
  name: z.string().trim().min(1).max(100),
  password: z.string().min(MIN_PASSWORD).max(MAX_PASSWORD).optional(),
});

/** Before BetterAuth, accounts lived in these collections. */
const legacy = (name) => mongoose.connection.collection(name);

/** Sets the password, and ends every session that began with the old one. */
async function setPassword(user, passwordHash, tx) {
  await Account.updateOne(
    { userId: user._id, providerId: 'credential' },
    { $set: { password: passwordHash }, $setOnInsert: { accountId: user.id } }, { session: tx, upsert: true },
  );
  await Session.deleteMany({ userId: user._id }, { session: tx });
  await clearLock(user.email, tx);
}

/**
 * Makes the owner of this address an Admin. Run from the server only, and safe to repeat. Only for
 * addresses in ADMIN_EMAILS. Without a password, the one they have is left alone.
 * An Admin from before BetterAuth keeps the same id, so their history stays theirs.
 */
export async function setAdmin(input, config) {
  const parsed = schema.safeParse({ ...input, email: input.email?.trim() });
  if (!parsed.success) throw badRequest('INVALID_INPUT', parsed.error.issues.map((i) => i.path.join('.')));
  const { email, name, password } = parsed.data;
  if (!config.ADMIN_EMAILS.includes(email)) throw forbidden('NOT_IN_ADMIN_EMAILS');
  if (email.endsWith(CHILD_EMAIL_DOMAIN)) throw conflict('EMAIL_IN_USE');
  const passwordHash = password && await hashPassword(password);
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
    if (passwordHash) await setPassword(user, passwordHash, tx);
    const oldIds = older.map((u) => u._id);
    await legacy('users').deleteMany({ _id: { $in: oldIds } }, { session: tx });
    await legacy('sessions').deleteMany({ userId: { $in: oldIds } }, { session: tx });
    const before = older.length > 0 ? 'CONVERTED' : 'CREATED';
    const outcome = existing ? 'UPDATED' : before;
    await audit(null, 'ADMIN_SET', { targetId: user.id, details: { outcome, passwordSet: Boolean(passwordHash) } }, tx);
    return { user, outcome };
  });
}
