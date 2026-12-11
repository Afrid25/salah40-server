import { randomBytes } from 'node:crypto';
import { Account, Session, User, ConsentRecord, Enrollment, Participant } from '../models/index.js';
import { hashPassword } from '../crypto.js';
import { CHILD_EMAIL_DOMAIN, MENTOR_CONSENT } from '../domain/rules.js';
import { todayIn } from '../domain/dates.js';
import { AppError, badRequest, conflict, notFound, unprocessable } from '../errors.js';
import { audit, inTx } from './audit.js';
import { clearLock } from './lockout.js';
import { enrollmentInScope } from './participants.js';

const DUPLICATE_KEY = 11000;
export const MIN_PASSWORD = 8;
export const MAX_PASSWORD = 128;
export const USERNAME = /^[a-z0-9_.]{3,30}$/; // what BetterAuth's username plugin accepts

const simplify = (text) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

function assertPassword(password) {
  const isValid = typeof password === 'string' && password.length >= MIN_PASSWORD && password.length <= MAX_PASSWORD;
  if (!isValid) throw badRequest('INVALID_INPUT', ['password']);
}

/** The child, for the mentor they have now. A mentor from an earlier cycle counts as a stranger. */
async function childOf(mentor, enrollmentId, session = null) {
  const enrollment = await enrollmentInScope(mentor, enrollmentId);
  const latest = await Enrollment.findOne({ participantId: enrollment.participantId }).sort({ _id: -1 }).session(session);
  const isCurrent = mentor.role === 'MENTOR' && latest.mentorId.equals(mentor._id);
  const participant = isCurrent && await Participant.findOne({ _id: enrollment.participantId, archivedAt: null }).session(session);
  if (!participant) throw notFound();
  return participant;
}

const refuseTaken = (error) => {
  if (error.code === DUPLICATE_KEY && !(error instanceof AppError)) throw conflict('USERNAME_TAKEN');
  throw error;
};

/** The child's username, or null while they have no login. */
export async function childUsername(mentor, enrollmentId) {
  const { userId } = await childOf(mentor, enrollmentId);
  const user = userId && await User.findById(userId);
  return user?.username ?? null;
}

/** Creates the login and records the guardian's consent, all or nothing. */
export async function createChildLogin(mentor, enrollmentId, { username, password, consent }, config) {
  if (consent !== true) throw unprocessable('CONSENT_REQUIRED');
  const login = String(username ?? '').trim().toLowerCase();
  if (!USERNAME.test(login)) throw badRequest('INVALID_INPUT', ['username']);
  assertPassword(password);
  const { displayName } = await childOf(mentor, enrollmentId);
  if (simplify(login) === simplify(displayName)) throw unprocessable('USERNAME_IS_REAL_NAME');
  const passwordHash = await hashPassword(password);

  return inTx(async (tx) => {
    const participant = await childOf(mentor, enrollmentId, tx); // again, so a change meanwhile is caught
    if (participant.userId) throw conflict('ALREADY_EXISTS');
    if (participant.consentStatus === 'WITHDRAWN') throw unprocessable('CONSENT_WITHDRAWN'); // only the Admin may restore it
    const [user] = await User.create([{
      role: 'PARTICIPANT', status: 'ACTIVE', name: participant.displayName, participantId: participant._id,
      username: login, displayUsername: login, email: `${randomBytes(16).toString('hex')}${CHILD_EMAIL_DOMAIN}`,
    }], { session: tx });
    await Account.create([{ userId: user._id, providerId: 'credential', accountId: user.id, password: passwordHash }], { session: tx });
    const linked = await Participant.updateOne(
      { _id: participant._id, userId: null, archivedAt: null, consentStatus: { $ne: 'WITHDRAWN' } },
      { userId: user._id, consentStatus: 'GRANTED' }, { session: tx },
    );
    if (linked.modifiedCount !== 1) throw conflict('ALREADY_EXISTS');
    await ConsentRecord.create([{ participantId: participant._id, status: 'GRANTED', method: MENTOR_CONSENT, consentDate: todayIn(config.TIME_ZONE), recordedBy: mentor._id }], { session: tx });
    await audit(mentor, 'CONSENT_GRANTED', { targetId: participant.id, details: { method: MENTOR_CONSENT } }, tx);
    await audit(mentor, 'CHILD_LOGIN_CREATED', { targetId: participant.id }, tx);
    return { username: login };
  }).catch(refuseTaken);
}

/** Sets a new password, signs the child out everywhere and lifts any lock. */
export async function resetChildPassword(mentor, enrollmentId, password) {
  assertPassword(password);
  await childOf(mentor, enrollmentId);
  const passwordHash = await hashPassword(password);
  await inTx(async (tx) => {
    const participant = await childOf(mentor, enrollmentId, tx);
    const user = participant.userId && await User.findById(participant.userId).session(tx);
    if (!user?.username) throw conflict('NO_LOGIN');
    await Account.updateOne({ userId: user._id, providerId: 'credential' }, { password: passwordHash }, { session: tx });
    await Session.deleteMany({ userId: user._id }, { session: tx });
    await clearLock(user.username, tx);
    await audit(mentor, 'CHILD_PASSWORD_RESET', { targetId: participant.id }, tx);
  });
}
