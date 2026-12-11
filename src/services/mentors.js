import { Enrollment, MentorAuthorization, OneTimeCode, Session, User } from '../models/index.js';
import { conflict, notFound } from '../errors.js';
import { audit, inTx } from './audit.js';
import { CODE_HOURS, issueInvite, STAFF_ROLES } from './auth.js';

const HOUR = 3_600_000;

async function invite(user, tx) {
  const token = await issueInvite(user, tx);
  await MentorAuthorization.updateOne({ userId: user._id }, { inviteExpiresAt: new Date(Date.now() + CODE_HOURS * HOUR) }, { session: tx });
  return { user, token };
}

/**
 * Puts an email in the registry. The person must still prove they control it. Someone revoked
 * earlier keeps their history and authenticator, but must verify again and choose a new password.
 */
export async function authorizeMentor(admin, { email, name }) {
  const address = email.toLowerCase();
  return inTx(async (tx) => {
    const staff = await User.findOne({ loginId: address, role: { $in: STAFF_ROLES } }).session(tx);
    const prior = staff && await MentorAuthorization.findOne({ userId: staff._id }).session(tx);
    if (staff && prior?.status !== 'REVOKED') throw conflict('ALREADY_EXISTS');
    const user = staff
      ? await User.findByIdAndUpdate(staff._id, { $set: { name, status: 'INVITED' }, $unset: { passwordHash: 1, emailVerifiedAt: 1 } }, { session: tx, returnDocument: 'after' })
      : (await User.create([{ role: 'MENTOR', loginId: address, name, status: 'INVITED' }], { session: tx }))[0];
    await MentorAuthorization.updateOne(
      { userId: user._id },
      { email: address, status: 'AUTHORIZED', authorizedBy: admin._id, authorizedAt: new Date() }, { session: tx, upsert: true },
    );
    await audit(admin, prior ? 'MENTOR_REAUTHORIZED' : 'MENTOR_AUTHORIZED', { targetId: user.id }, tx);
    return invite(user, tx);
  });
}

export async function resendInvite(admin, userId) {
  return inTx(async (tx) => {
    const user = await User.findOne({ _id: userId, role: 'MENTOR', status: 'INVITED' }).session(tx);
    if (!user || !await MentorAuthorization.exists({ userId, status: 'AUTHORIZED' }).session(tx)) throw conflict('NOT_INVITED');
    await audit(admin, 'MENTOR_INVITE_RESENT', { targetId: user.id }, tx);
    return invite(user, tx);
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
    const restored = user.emailVerifiedAt ? 'ACTIVE' : 'INVITED';
    await User.updateOne({ _id: userId }, { status: to === 'AUTHORIZED' ? restored : 'SUSPENDED' }, { session: tx });
    if (to !== 'AUTHORIZED') {
      await Session.deleteMany({ userId }, { session: tx });
      await OneTimeCode.deleteMany({ userId }, { session: tx });
      await MentorAuthorization.updateOne({ userId }, { inviteExpiresAt: new Date() }, { session: tx });
    }
    await audit(admin, action, { targetId: user.id, reason }, tx);
  });
}

function invitationState(user, authorization) {
  if (user.emailVerifiedAt) return 'ACCEPTED';
  return authorization.inviteExpiresAt > new Date() ? 'PENDING' : 'EXPIRED';
}

/** The registry, for the Admin. `children` counts those who would need a new mentor. */
export async function listMentors({ skip, limit }) {
  const [list, total] = await Promise.all([
    MentorAuthorization.find().sort({ email: 1 }).skip(skip).limit(limit).populate('userId', 'name emailVerifiedAt totpEnabled').lean(),
    MentorAuthorization.countDocuments(),
  ]);
  const counts = await Enrollment.aggregate([
    { $match: { mentorId: { $in: list.map((a) => a.userId._id) }, closedAt: null } }, { $group: { _id: '$mentorId', n: { $sum: 1 } } },
  ]);
  const children = new Map(counts.map((c) => [String(c._id), c.n]));
  return {
    total,
    list: list.map((a) => ({
      _id: a.userId._id, name: a.userId.name, email: a.email, authorization: a.status, invitation: invitationState(a.userId, a),
      authorizedAt: a.authorizedAt, totpEnabled: a.userId.totpEnabled, children: children.get(String(a.userId._id)) ?? 0,
    })),
  };
}
