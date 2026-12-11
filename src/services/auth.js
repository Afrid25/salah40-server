import * as OTPAuth from 'otpauth';
import { MentorAuthorization, OneTimeCode, Participant, Session, User } from '../models/index.js';
import { checkPassword, decrypt, encrypt, hashPassword, randomToken, readableCode, sha256 } from '../crypto.js';
import { ageOn } from '../domain/rules.js';
import { todayIn } from '../domain/dates.js';
import { conflict, forbidden, unauthorized, unprocessable } from '../errors.js';
import { audit, inTx } from './audit.js';

const HOUR = 3_600_000;
const SESSION_HOURS = { ADMIN: 12, MENTOR: 24 * 7, PARTICIPANT: 24 * 14, TRACKER: 24 * 14 };
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60_000;
const MAX_CODE_ATTEMPTS = 5;
export const CODE_HOURS = 24;
const RESET_HOURS = 1;
const RECOVERY_SESSION_HOURS = 0.5;
const RESET_COOLDOWN_MS = 5 * 60_000;
export const STAFF_ROLES = Object.freeze(['ADMIN', 'MENTOR']);

const needsMfa = (user) => STAFF_ROLES.includes(user.role)
  || (user.role === 'TRACKER' && ageOn(user.birthDate, todayIn('Asia/Dhaka')) >= 18);

export const mfaState = (user, session) => {
  if (!needsMfa(user)) return 'DONE';
  if (session.recovering) return 'SETUP';
  if (session.mfa) return 'DONE';
  return user.totpEnabled ? 'VERIFY' : 'SETUP';
};

export async function startSession(user, dbSession = null, extra = {}) {
  const token = randomToken();
  const [session] = await Session.create([{
    userId: user._id, tokenHash: sha256(token), csrf: randomToken(), mfa: false,
    expiresAt: new Date(Date.now() + SESSION_HOURS[user.role] * HOUR), ...extra,
  }], { session: dbSession });
  return { token, session };
}

/** Which accounts each sign-in choice can reach. The choice only narrows the search; the role comes from the database. */
const SIGN_IN_ROLES = { USER: ['PARTICIPANT', 'TRACKER'], MENTOR: ['MENTOR'], ADMIN: ['ADMIN'] };

/** Checked at sign-in and on every request. A mentor needs the Admin's authorization and a verified email. */
export async function mayUse(user) {
  if (user.status !== 'ACTIVE') return false;
  if (user.role !== 'MENTOR') return true;
  const authorized = await MentorAuthorization.exists({ userId: user._id, email: user.loginId, status: 'AUTHORIZED' });
  return Boolean(user.emailVerifiedAt && authorized);
}

export async function login(loginId, password, accountType) {
  const user = await User.findOne({ loginId: loginId.trim().toLowerCase(), role: { $in: SIGN_IN_ROLES[accountType] } });
  const locked = user?.lockedUntil > new Date();
  const ok = await checkPassword(user?.passwordHash, password);
  if (user && !ok && !locked) await recordFailure(user);
  const allowed = Boolean(user) && await mayUse(user);
  if (ok && !allowed) await audit(user, 'SIGN_IN_REFUSED', { outcome: 'REFUSED', targetId: user.id });
  if (!ok || locked || !allowed) throw unauthorized('SIGN_IN_FAILED'); // one message for every cause
  await User.updateOne({ _id: user._id }, { failedLogins: 0, $unset: { lockedUntil: 1 } });
  return { user, ...(await startSession(user)) };
}

/** Counts failures for passwords and second-factor codes alike. */
async function recordFailure(user) {
  const { failedLogins } = await User.findByIdAndUpdate(user._id, { $inc: { failedLogins: 1 } }, { returnDocument: 'after' });
  const lock = failedLogins >= MAX_FAILURES;
  if (lock) await User.updateOne({ _id: user._id }, { failedLogins: 0, lockedUntil: new Date(Date.now() + LOCK_MS) });
  await audit(user, lock ? 'SIGN_IN_LOCKED' : 'SIGN_IN_FAILED', { outcome: 'REFUSED' });
}

const totpFor = (user, secret) => new OTPAuth.TOTP({ issuer: 'Salah40', label: user.loginId, secret: OTPAuth.Secret.fromBase32(secret) });

const isRecovering = (user, session) => user.totpEnabled && session.recovering;

/** The new secret stays with this session until a code proves it works, so an existing one is never lost. */
export async function beginMfaSetup(user, session, key) {
  if (user.totpEnabled && !session.recovering) throw forbidden('MFA_ALREADY_ENABLED');
  const secret = new OTPAuth.Secret({ size: 20 }).base32;
  await Session.updateOne({ _id: session._id }, { pendingTotpSecret: encrypt(secret, key) });
  return { secret, url: totpFor(user, secret).toString() };
}

const totpStep = (user, encrypted, code, key) => {
  const delta = encrypted ? totpFor(user, decrypt(encrypted, key)).validate({ token: code, window: 1 }) : null;
  return delta === null ? null : Math.floor(Date.now() / 30_000) + delta;
};

const assertUnlocked = (user) => { if (user.lockedUntil > new Date()) throw unauthorized('SIGN_IN_FAILED'); };

async function refuseCode(user) {
  await recordFailure(user);
  throw unauthorized('INVALID_CODE');
}

/** A code works once: its time step must be newer than the last one used. */
async function consumeTotp(user, code, key) {
  assertUnlocked(user);
  const step = totpStep(user, user.totpSecret, code, key);
  if (step !== null) {
    const used = await User.updateOne({ _id: user._id, lastTotpStep: { $lt: step } }, { lastTotpStep: step });
    if (used.modifiedCount === 1) return;
  }
  await refuseCode(user);
}

/** An authenticator code, or a recovery code, which is used up. */
async function consumeSecondFactor(user, code, key) {
  const normalized = code.trim().toUpperCase();
  if (/^\d{6}$/.test(normalized)) await consumeTotp(user, normalized, key);
  else {
    assertUnlocked(user);
    const used = await User.updateOne({ _id: user._id, recoveryHashes: sha256(normalized) }, { $pull: { recoveryHashes: sha256(normalized) } });
    if (used.modifiedCount !== 1) await refuseCode(user);
    await audit(user, 'RECOVERY_CODE_USED');
  }
  await User.updateOne({ _id: user._id }, { failedLogins: 0 });
}

/** Turns on the authenticator being set up, replacing any old one, and gives this session a new token. */
export async function enableMfa(user, session, code, key) {
  const replacing = isRecovering(user, session);
  if (user.totpEnabled && !replacing) throw forbidden('MFA_ALREADY_ENABLED');
  assertUnlocked(user);
  const step = totpStep(user, session.pendingTotpSecret, code, key);
  if (step === null) await refuseCode(user);
  const recoveryCodes = Array.from({ length: 8 }, () => readableCode(12));
  const token = randomToken();
  await inTx(async (tx) => {
    const claimed = await Session.updateOne(
      { _id: session._id, pendingTotpSecret: session.pendingTotpSecret, expiresAt: { $gt: new Date() } },
      { $set: { mfa: true, recovering: false, tokenHash: sha256(token), expiresAt: new Date(Date.now() + SESSION_HOURS[user.role] * HOUR) }, $unset: { pendingTotpSecret: 1 } },
      { session: tx },
    );
    if (claimed.modifiedCount !== 1) throw unauthorized('INVALID_CODE');
    const saved = await User.updateOne(
      { _id: user._id, status: 'ACTIVE', ...(!replacing && { totpEnabled: false }) },
      { totpEnabled: true, totpSecret: session.pendingTotpSecret, lastTotpStep: step, failedLogins: 0, recoveryHashes: recoveryCodes.map(sha256) },
      { session: tx },
    );
    if (saved.modifiedCount !== 1) throw forbidden('MFA_ALREADY_ENABLED');
    if (replacing) await Session.deleteMany({ userId: user._id, _id: { $ne: session._id } }, { session: tx });
    await audit(user, replacing ? 'MFA_REPLACED' : 'MFA_ENABLED', {}, tx);
  });
  return { recoveryCodes, token, replaced: Boolean(replacing) };
}

/** After a second factor, the session gets a new token. */
export async function verifyMfa(user, session, code, key) {
  await consumeSecondFactor(user, code, key);
  const token = randomToken();
  await Session.updateOne({ _id: session._id }, { mfa: true, tokenHash: sha256(token) });
  return token;
}

// --- Recovery. Nothing here skips a second factor: it only lets a proven owner set up a new one.

const hoursFromNow = (hours) => new Date(Date.now() + hours * HOUR);
const isStaff = { role: { $in: STAFF_ROLES }, status: 'ACTIVE' };

/** The signed-in owner changes phones: password and a current code, then a fresh setup. */
export async function replaceMfa(user, session, password, code, key) {
  if (!user.totpEnabled) throw forbidden();
  assertUnlocked(user);
  if (!await checkPassword(user.passwordHash, password)) {
    await recordFailure(user);
    throw unauthorized('SIGN_IN_FAILED');
  }
  await consumeSecondFactor(user, code, key);
  await Session.updateOne({ _id: session._id }, { mfa: false, recovering: true, expiresAt: hoursFromNow(RECOVERY_SESSION_HOURS) });
  await audit(user, 'MFA_REPLACE_STARTED');
}

/** Returns null for anyone who may not reset, without saying why. Children's resets come from the Admin. */
export async function requestPasswordReset(email) {
  const user = await User.findOne({ loginId: email.toLowerCase(), ...isStaff });
  if (!user) return null;
  const recent = { userId: user._id, purpose: 'PASSWORD_RESET', createdAt: { $gt: new Date(Date.now() - RESET_COOLDOWN_MS) } };
  if (await OneTimeCode.exists(recent)) return null;
  const token = randomToken();
  await inTx(async (tx) => {
    await OneTimeCode.create([{ purpose: 'PASSWORD_RESET', userId: user._id, codeHash: sha256(token), expiresAt: hoursFromNow(RESET_HOURS) }], { session: tx });
    await audit(user, 'PASSWORD_RESET_REQUESTED', {}, tx);
  });
  return { user, token };
}

/** Changes the password and signs everyone out. Signing in still needs the second factor, and a lock stays. */
export async function resetPassword(token, password) {
  const passwordHash = await hashPassword(password);
  return inTx(async (tx) => {
    const claimed = await OneTimeCode.findOneAndUpdate(
      { purpose: 'PASSWORD_RESET', codeHash: sha256(token), usedAt: null, expiresAt: { $gt: new Date() } }, { usedAt: new Date() }, { session: tx },
    );
    if (!claimed) throw unauthorized('INVALID_CODE');
    const user = await User.findOneAndUpdate({ _id: claimed.userId, ...isStaff }, { passwordHash }, { session: tx });
    if (!user) throw unauthorized('INVALID_CODE');
    await OneTimeCode.deleteMany({ userId: user._id, purpose: 'PASSWORD_RESET', usedAt: null }, { session: tx });
    await Session.deleteMany({ userId: user._id }, { session: tx });
    await audit(user, 'PASSWORD_RESET', {}, tx);
    return user;
  });
}

/** Issues the link for someone who lost both phone and recovery codes. The current password is still needed. */
export async function issueMfaRecovery(actor, user, reason) {
  if (user.status !== 'ACTIVE' || !user.totpEnabled) throw conflict('NOTHING_TO_RECOVER');
  const token = randomToken();
  await inTx(async (tx) => {
    await OneTimeCode.deleteMany({ userId: user._id, purpose: 'MFA_RECOVERY' }, { session: tx });
    await OneTimeCode.create([{ purpose: 'MFA_RECOVERY', userId: user._id, codeHash: sha256(token), expiresAt: hoursFromNow(CODE_HOURS) }], { session: tx });
    await audit(actor, 'MFA_RECOVERY_APPROVED', { targetId: user.id, reason }, tx);
  });
  return token;
}

/** An Admin vouches for a mentor, proving it is really the Admin with a fresh authenticator code. */
export async function approveMfaRecovery(admin, mentor, { code, reason }, key) {
  await consumeTotp(admin, code, key);
  return issueMfaRecovery(admin, mentor, reason);
}

/** Emailed or operator-issued link plus the current password. The old authenticator works until the new one is proven. */
export async function startMfaRecovery(token, password) {
  const usable = { purpose: 'MFA_RECOVERY', codeHash: sha256(token), usedAt: null, expiresAt: { $gt: new Date() } };
  const found = await OneTimeCode.findOne(usable);
  const user = found && await User.findOne({ _id: found.userId, ...isStaff });
  if (!user) throw unauthorized('INVALID_CODE');
  assertUnlocked(user);
  if (!await checkPassword(user.passwordHash, password)) {
    await recordFailure(user);
    throw unauthorized('SIGN_IN_FAILED');
  }
  return inTx(async (tx) => {
    const claimed = await OneTimeCode.updateOne({ _id: found._id, ...usable }, { usedAt: new Date() }, { session: tx });
    if (claimed.modifiedCount !== 1) throw unauthorized('INVALID_CODE');
    await Session.deleteMany({ userId: user._id }, { session: tx });
    await audit(user, 'MFA_RECOVERY_STARTED', {}, tx);
    return { user, ...(await startSession(user, tx, { recovering: true, expiresAt: hoursFromNow(RECOVERY_SESSION_HOURS) })) };
  });
}

/** Creates an invited Admin, from the server only. Mentors are authorized in mentors.js. */
export async function inviteAdmin({ email, name }) {
  return inTx(async (session) => {
    const loginId = email.toLowerCase();
    if (await User.exists({ loginId, role: { $in: STAFF_ROLES } }).session(session)) throw conflict('ALREADY_EXISTS');
    const [user] = await User.create([{ role: 'ADMIN', loginId, name, status: 'INVITED' }], { session });
    const token = await issueInvite(user, session);
    await audit(null, 'ADMIN_AUTHORIZED', { targetId: user.id }, session);
    return { user, token };
  });
}

export async function issueInvite(user, session) {
  const token = randomToken();
  await OneTimeCode.deleteMany({ userId: user._id, purpose: 'INVITE' }, { session });
  await OneTimeCode.create([{ purpose: 'INVITE', userId: user._id, codeHash: sha256(token), expiresAt: new Date(Date.now() + CODE_HOURS * HOUR) }], { session });
  return token;
}

export async function acceptInvite(token, password) {
  const passwordHash = await hashPassword(password);
  return inTx(async (session) => {
    const invite = await OneTimeCode.findOneAndUpdate(
      { purpose: 'INVITE', codeHash: sha256(token), usedAt: null, expiresAt: { $gt: new Date() } },
      { usedAt: new Date() }, { session },
    );
    if (!invite) throw unauthorized('INVALID_CODE');
    const user = await User.findOneAndUpdate(
      { _id: invite.userId, status: 'INVITED' },
      { passwordHash, status: 'ACTIVE', emailVerifiedAt: new Date() }, { session, returnDocument: 'after' },
    );
    if (!user) throw unauthorized('INVALID_CODE');
    // The Admin's authorization is a separate check: holding the link is not enough.
    const revoked = user.role === 'MENTOR' && !await MentorAuthorization.exists({ userId: user._id, email: user.loginId, status: 'AUTHORIZED' }).session(session);
    if (revoked) throw unauthorized('INVALID_CODE');
    await audit(user, 'EMAIL_VERIFIED', { targetId: user.id }, session);
    return { user, ...(await startSession(user, session)) };
  });
}

/** Issues an activation or reset code. Only its hash is stored. */
export async function issueActivationCode(actor, participant) {
  if (participant.consentStatus !== 'GRANTED') throw unprocessable('CONSENT_REQUIRED');
  const code = readableCode(10);
  await inTx(async (session) => {
    await OneTimeCode.deleteMany({ participantId: participant._id }, { session });
    await OneTimeCode.create([{ purpose: 'ACTIVATE', participantId: participant._id, codeHash: sha256(code), expiresAt: new Date(Date.now() + CODE_HOURS * HOUR) }], { session });
    await audit(actor, 'ACTIVATION_CODE_ISSUED', { targetId: participant.id }, session);
  });
  return code;
}

/** Links a login to an existing profile, or resets the same login. Never creates a profile. */
export async function activate(participantCode, code, password) {
  const passwordHash = await hashPassword(password);
  const participant = await Participant.findOne({ code: participantCode.trim().toUpperCase(), archivedAt: null, consentStatus: 'GRANTED' });
  const pending = participant && await OneTimeCode.findOneAndUpdate(
    { purpose: 'ACTIVATE', participantId: participant._id, usedAt: null, attempts: { $lt: MAX_CODE_ATTEMPTS }, expiresAt: { $gt: new Date() } },
    { $inc: { attempts: 1 } },
  );
  if (!pending || pending.codeHash !== sha256(code.trim().toUpperCase())) throw unauthorized('INVALID_CODE');
  return inTx(async (session) => {
    const claimed = await OneTimeCode.updateOne({ _id: pending._id, usedAt: null }, { usedAt: new Date() }, { session });
    if (claimed.modifiedCount !== 1) throw unauthorized('INVALID_CODE');
    const user = await linkUser(participant, passwordHash, session);
    await audit(user, 'PARTICIPANT_ACTIVATED', { targetId: participant.id }, session);
    return { user, ...(await startSession(user, session)) };
  });
}

async function linkUser(participant, passwordHash, session) {
  if (participant.userId) {
    await Session.deleteMany({ userId: participant.userId }, { session });
    const user = await User.findOneAndUpdate({ _id: participant.userId, status: 'ACTIVE' }, { passwordHash, failedLogins: 0, $unset: { lockedUntil: 1 } }, { session, returnDocument: 'after' });
    if (!user) throw unauthorized('INVALID_CODE');
    return user;
  }
  const [user] = await User.create([{
    role: 'PARTICIPANT', loginId: participant.code.toLowerCase(), name: participant.displayName,
    passwordHash, status: 'ACTIVE', participantId: participant._id,
  }], { session });
  const linked = await Participant.updateOne({ _id: participant._id, userId: null, archivedAt: null, consentStatus: 'GRANTED' }, { userId: user._id }, { session });
  if (linked.modifiedCount !== 1) throw unprocessable('ALREADY_ACTIVATED');
  return user;
}
