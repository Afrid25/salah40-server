import { Account, Enrollment, MentorAuthorization, Session, User } from '../models/index.js';
import { conflict, notFound } from '../errors.js';
import { audit, inTx } from './audit.js';

/**
 * Puts an email in the registry. Google proves the person owns it when they sign in. Someone
 * revoked earlier keeps their history, but must sign in afresh.
 */
export async function authorizeMentor(admin, { email, name }) {
  const address = email.toLowerCase();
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
    await audit(admin, prior ? 'MENTOR_REAUTHORIZED' : 'MENTOR_AUTHORIZED', { targetId: user.id }, tx);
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

/** The registry, for the Admin. `children` counts those who would need a new mentor. */
export async function listMentors({ skip, limit }) {
  const [list, total] = await Promise.all([
    MentorAuthorization.find().sort({ email: 1 }).skip(skip).limit(limit).populate('userId', 'name').lean(),
    MentorAuthorization.countDocuments(),
  ]);
  const ids = list.map((a) => a.userId._id);
  const joined = new Set((await Account.distinct('userId', { userId: { $in: ids }, providerId: 'google' })).map(String));
  const counts = await Enrollment.aggregate([
    { $match: { mentorId: { $in: ids }, closedAt: null } }, { $group: { _id: '$mentorId', n: { $sum: 1 } } },
  ]);
  const children = new Map(counts.map((c) => [String(c._id), c.n]));
  return {
    total,
    list: list.map((a) => ({
      _id: a.userId._id, name: a.userId.name, email: a.email, authorization: a.status,
      authorizedAt: a.authorizedAt, hasSignedIn: joined.has(String(a.userId._id)), children: children.get(String(a.userId._id)) ?? 0,
    })),
  };
}
