import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { Account, MentorAuthorization, Session, User } from '../models/index.js';
import { checkPassword, hashPassword } from '../crypto.js';
import { AppError, badRequest, conflict, notFound, unprocessable } from '../errors.js';
import { mayUse } from './access.js';
import { audit, inTx } from './audit.js';
import { createMailer, deliver, mailError, resetEmail, welcomeEmail } from './mail.js';
import { clearLock } from './lockout.js';
import { withinLimit } from './rate.js';

export const RESET_SECONDS = 3600;
const WELCOME_SECONDS = 24 * 3600;
const WRONG_TRIES = 5;
const WRONG_WINDOW_MS = 15 * 60_000;

// After the #, so the secret never reaches a server log or another site.
const linkTo = (config, token) => `${config.APP_ORIGIN}/reset-password#token=${token}`;

/** Every unused link of this person's. A link's value is the user's id. */
const dropLinks = (userId) => mongoose.connection.collection('verification').deleteMany({ value: String(userId) });

/** For BetterAuth, which made the token. Children and people without access get nothing, and nobody is told. */
export const resetSender = (config) => {
  const send = createMailer(config);
  return async ({ user: { id }, token }) => {
    const user = await User.findById(id);
    if (user.role === 'PARTICIPANT' || !await mayUse(user, config)) return;
    try {
      await send({ to: user.email, ...resetEmail({ link: linkTo(config, token) }) });
      console.info('Reset email sent');
    } catch (error) {
      console.error('Reset email failed', JSON.stringify(mailError(error))); // the asker is told nothing either way
    }
  };
};

/** After a reset. BetterAuth has already ended every session. */
export async function afterReset({ user: { id } }) {
  const user = await User.findById(id);
  await Promise.all([dropLinks(id), clearLock(user.email)]);
  await audit(user, 'PASSWORD_RESET', { targetId: id });
}

/** Sends a mentor a link to set a password, when the Admin asks. */
export async function mailMentor(admin, userId, kind, auth, config) {
  const user = await User.findOne({ _id: userId, role: 'MENTOR' });
  if (!user) throw notFound();
  if (!await MentorAuthorization.exists({ userId, status: 'AUTHORIZED' })) throw unprocessable('MENTOR_NOT_ACTIVE');
  const isWelcome = kind === 'WELCOME';
  const token = randomBytes(24).toString('base64url');
  const { internalAdapter } = await auth.$context;
  await internalAdapter.createVerificationValue({
    identifier: `reset-password:${token}`, value: user.id,
    expiresAt: new Date(Date.now() + (isWelcome ? WELCOME_SECONDS : RESET_SECONDS) * 1000),
  });
  const email = isWelcome ? welcomeEmail({ name: user.name, link: linkTo(config, token) }) : resetEmail({ link: linkTo(config, token) });
  await deliver(config, { to: user.email, ...email });
  await audit(admin, isWelcome ? 'MENTOR_WELCOMED' : 'MENTOR_RESET_SENT', { targetId: user.id });
}

/** Sets (or replaces) a password, and ends every session that began with the old one. */
export async function setPassword(user, passwordHash, tx) {
  await Account.updateOne(
    { userId: user._id, providerId: 'credential' },
    { $set: { password: passwordHash }, $setOnInsert: { accountId: user.id } }, { session: tx, upsert: true },
  );
  await Session.deleteMany({ userId: user._id }, { session: tx });
  await clearLock(user.email, tx);
}

/** The Admin gives a mentor a password, or replaces it. Audited, never with the password. */
export async function setMentorPassword(admin, userId, password) {
  const passwordHash = await hashPassword(password);
  await inTx(async (tx) => {
    const user = await User.findOne({ _id: userId, role: 'MENTOR' }).session(tx);
    if (!user) throw notFound();
    await setPassword(user, passwordHash, tx);
    await audit(admin, 'MENTOR_PASSWORD_SET', { targetId: user.id }, tx);
  });
  await dropLinks(userId);
}

/** An Admin or mentor changes their own. Every other device is signed out. */
export async function changePassword(user, sessionId, { currentPassword, newPassword }) {
  if (!await withinLimit(`password|${user.id}`, WRONG_TRIES, WRONG_WINDOW_MS)) throw new AppError(429, 'LOCKED_OUT');
  const account = await Account.findOne({ userId: user._id, providerId: 'credential' });
  if (!account?.password) throw conflict('NO_PASSWORD');
  if (!await checkPassword(account.password, currentPassword)) throw badRequest('WRONG_PASSWORD');
  const password = await hashPassword(newPassword);
  await inTx(async (tx) => {
    await Account.updateOne({ _id: account._id }, { password }, { session: tx });
    await Session.deleteMany({ userId: user._id, _id: { $ne: sessionId } }, { session: tx });
    await audit(user, 'PASSWORD_CHANGED', { targetId: user.id }, tx);
  });
  await dropLinks(user._id);
}
