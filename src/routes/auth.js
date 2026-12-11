import { Router } from 'express';
import { Session, User } from '../models/index.js';
import { body, limiter, signedIn } from '../middleware/index.js';
import { hashPassword } from '../crypto.js';
import { accountTypeFor } from '../domain/rules.js';
import { todayIn } from '../domain/dates.js';
import { forbidden, unprocessable } from '../errors.js';
import { audit } from '../services/audit.js';
import * as auth from '../services/auth.js';
import { clearSessionCookie, ok, setSessionCookie } from './http.js';
import { schemas } from './schemas.js';

const view = (user, session) => ({
  id: user.id, name: user.name, role: user.role, language: user.language, mfa: auth.mfaState(user, session), csrf: session.csrf,
});

const notice = (mailer, user, text) => mailer.send({ to: user.loginId, subject: 'Salah40 — নিরাপত্তা / Security', text })
  .catch((error) => console.error('Security email failed', error));

export const me = (req, res) => ok(res, req.user ? view(req.user, req.session) : null);

export function authRoutes(config, mailer) {
  const r = Router();
  const guard = limiter(config.AUTH_RATE_LIMIT, 15 * 60_000);
  const begin = (res, { user, token, session }) => { setSessionCookie(res, token, config); ok(res, view(user, session)); };

  r.post('/login', guard, body(schemas.login), async (req, res) => begin(res, await auth.login(req.body.loginId, req.body.password, req.body.accountType)));
  r.post('/accept-invite', guard, body(schemas.acceptInvite), async (req, res) => begin(res, await auth.acceptInvite(req.body.token, req.body.password)));
  r.post('/activate', guard, body(schemas.activate), async (req, res) =>
    begin(res, await auth.activate(req.body.participantCode, req.body.code, req.body.password)));

  r.post('/register-tracker', guard, body(schemas.registerTracker), async (req, res) => {
    if (!config.TRACKER_REGISTRATION_ENABLED) throw unprocessable('TRACKER_REGISTRATION_DISABLED');
    const { email, name, birthDate, password } = req.body;
    if (accountTypeFor(birthDate, todayIn(config.TIME_ZONE)) !== 'PERSONAL') throw unprocessable('NOT_ELIGIBLE');
    const user = await User.create({ role: 'TRACKER', loginId: email.toLowerCase(), name, birthDate, status: 'ACTIVE', passwordHash: await hashPassword(password) });
    await audit(user, 'TRACKER_REGISTERED', { targetId: user.id });
    begin(res, { user, ...(await auth.startSession(user)) });
  });

  r.post('/logout', signedIn, async (req, res) => {
    await Session.deleteOne({ _id: req.session._id });
    clearSessionCookie(res);
    ok(res);
  });
  r.patch('/language', signedIn, body(schemas.language), async (req, res) => {
    await User.updateOne({ _id: req.user._id }, req.body);
    ok(res);
  });

  r.post('/mfa/setup', guard, signedIn, async (req, res) => {
    if (auth.mfaState(req.user, req.session) !== 'SETUP') throw forbidden('MFA_ALREADY_ENABLED');
    ok(res, await auth.beginMfaSetup(req.user, req.session, config.ENCRYPTION_KEY));
  });
  r.post('/mfa/enable', guard, signedIn, body(schemas.code), async (req, res) => {
    const { recoveryCodes, token, replaced } = await auth.enableMfa(req.user, req.session, req.body.code, config.ENCRYPTION_KEY);
    setSessionCookie(res, token, config);
    if (replaced) notice(mailer, req.user, 'আপনার অথেনটিকেটর বদলানো হয়েছে। আপনি না করে থাকলে এখনই অ্যাডমিনকে জানান।\n\nYour authenticator was replaced. If this was not you, tell the Admin now.');
    ok(res, { recoveryCodes });
  });
  r.post('/mfa/verify', guard, signedIn, body(schemas.code), async (req, res) => {
    setSessionCookie(res, await auth.verifyMfa(req.user, req.session, req.body.code, config.ENCRYPTION_KEY), config);
    ok(res);
  });
  r.post('/mfa/replace', guard, signedIn, body(schemas.mfaReplace), async (req, res) => {
    if (auth.mfaState(req.user, req.session) !== 'DONE') throw forbidden('MFA_REQUIRED');
    await auth.replaceMfa(req.user, req.session, req.body.password, req.body.code, config.ENCRYPTION_KEY);
    ok(res);
  });

  // Answers at once and the same way for every address, so it cannot reveal who has an account.
  r.post('/password/forgot', guard, body(schemas.forgot), (req, res) => {
    ok(res);
    sendReset(req.body.email).catch((error) => console.error('Password reset email failed', error));
  });
  async function sendReset(email) {
    const issued = await auth.requestPasswordReset(email);
    if (!issued) return;
    await mailer.send({
      to: issued.user.loginId, subject: 'Salah40 — পাসওয়ার্ড / Password',
      text: `নতুন পাসওয়ার্ড দিতে এই লিংক খুলুন (১ ঘণ্টা কার্যকর)। আপনি না চাইলে কিছু করতে হবে না।\nOpen this link to choose a new password. Valid for 1 hour. If you did not ask, do nothing.\n${config.APP_ORIGIN}/reset-password#${issued.token}`,
    });
  }
  r.post('/password/reset', guard, body(schemas.acceptInvite), async (req, res) => {
    const user = await auth.resetPassword(req.body.token, req.body.password);
    notice(mailer, user, 'আপনার পাসওয়ার্ড বদলানো হয়েছে। আপনি না করে থাকলে এখনই অ্যাডমিনকে জানান।\n\nYour password was changed. If this was not you, tell the Admin now.');
    ok(res);
  });
  r.post('/mfa/recover', guard, body(schemas.mfaRecover), async (req, res) => begin(res, await auth.startMfaRecovery(req.body.token, req.body.password)));
  return r;
}
