import { Account, MentorAuthorization, Session, User } from '../models/index.js';
import { conflict, notFound } from '../errors.js';
import { withLinks } from '../domain/links.js';
import { audit, inTx } from './audit.js';
import { hashPassword } from '../crypto.js';
import { setPassword } from './passwords.js';

/**
 * Puts an email in the registry. Google proves the person owns it when they sign in. Someone
 * revoked earlier keeps their history, but must sign in afresh.
 */
export async function authorizeMentor(admin, { email, name, password }) {
  const address = email.toLowerCase();
  const passwordHash = password && await hashPassword(password);
  return inTx(async (tx) => {
    const known = await User.findOne({ email: address }).session(tx);
    const prior = known && await MentorAuthorization.findOne({ userId: known._id }).session(tx);
    if (known && (known.role !== 'MENTOR' || prior?.status !== 'REVOKED')) throw conflict('ALREADY_EXISTS');
    const user = known
      ? await User.findByIdAndUpdate(known._id, { name, status: 'ACTIVE' }, { session: tx, returnDocument: 'after' })
      : (await User.create([{ role: 'MENTOR', status: 'ACTIVE', name, email: address, emailVerified: true }], { session: tx }))[0];
    await Session.deleteMany({ userId: user._id }, { session: tx });
    await MentorAuthorization.updateOne(
      { userId: user._id },
      { email: address, status: 'AUTHORIZED', authorizedBy: admin._id, authorizedAt: new Date() }, { session: tx, upsert: true },
    );
    if (passwordHash) await setPassword(user, passwordHash, tx);
    await audit(admin, prior ? 'MENTOR_REAUTHORIZED' : 'MENTOR_AUTHORIZED', { targetId: user.id, ...(passwordHash && { details: { passwordSet: true } }) }, tx);
    return user;
  });
}

const CHANGES = {
  SUSPEND: { from: ['AUTHORIZED'], to: 'SUSPENDED', action: 'ACCOUNT_SUSPENDED' },
  RESTORE: { from: ['SUSPENDED'], to: 'AUTHORIZED', action: 'ACCOUNT_REINSTATED' },
  REVOKE: { from: ['AUTHORIZED', 'SUSPENDED'], to: 'REVOKED', action: 'MENTOR_REVOKED' },
};

/** Suspends, restores or revokes. Ends access at once and deletes no history. */
export async function changeAccess(admin, userId, change, reason) {
  const { from, to, action } = CHANGES[change];
  await inTx(async (tx) => {
    const user = await User.findOne({ _id: userId, role: 'MENTOR' }).session(tx);
    if (!user) throw notFound();
    const changed = await MentorAuthorization.updateOne({ userId, status: { $in: from } }, { status: to }, { session: tx });
    if (changed.modifiedCount !== 1) throw conflict('STATUS_UNCHANGED');
    await User.updateOne({ _id: userId }, { status: to === 'AUTHORIZED' ? 'ACTIVE' : 'SUSPENDED' }, { session: tx });
    await Session.deleteMany({ userId }, { session: tx });
    await audit(admin, action, { targetId: user.id, reason }, tx);
  });
}

/** The registry, for the Admin. Every mentor serves every child, so none is left without one. */
export async function listMentors({ skip, limit }) {
  const [found, total] = await Promise.all([
    MentorAuthorization.find().sort({ email: 1 }).skip(skip).limit(limit).populate('userId', 'name').lean(),
    MentorAuthorization.countDocuments(),
  ]);
  const list = withLinks(found, 'userId'); // an authorization whose account is gone has no one to show
  const ids = list.map((a) => a.userId._id);
  const joined = new Set((await Account.distinct('userId', { userId: { $in: ids }, providerId: 'google' })).map(String));
  return {
    total,
    list: list.map((a) => ({
      _id: a.userId._id, name: a.userId.name, email: a.email, authorization: a.status,
      authorizedAt: a.authorizedAt, hasSignedIn: joined.has(String(a.userId._id)),
    })),
  };
}
