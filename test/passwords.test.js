// Email sign-in, forgotten passwords, and who may be an Admin.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import mongoose from 'mongoose';
import { Account, AuditLog, MentorAuthorization, Session, User } from '../src/models/index.js';
import { loadConfig } from '../src/config.js';
import { hashPassword } from '../src/crypto.js';
import { mayUse } from '../src/services/access.js';
import { setAdmin } from '../src/services/admins.js';
import { RESET_ANSWER_MS } from '../src/auth.js';
import { mailError, mailFault, outbox, resetEmail, sendTestEmail, welcomeEmail } from '../src/services/mail.js';
import { AUTH_ENV, Client, makeCycle, makeParticipant, makeUser, PASSWORD, startWorld } from './helpers.js';
import { googleSignIn } from './fakeGoogle.js';

const NEW_PASSWORD = 'another good password';
let w; let admin; let mentor; let hash;
before(async () => { w = await startWorld(); hash = await hashPassword(PASSWORD); });
after(() => w.stop());
const givePassword = ({ user }) => Account.create({ userId: user._id, providerId: 'credential', accountId: user.id, password: hash });
const verifications = () => mongoose.connection.collection('verification');
beforeEach(async () => {
  await w.reset();
  await verifications().deleteMany({});
  outbox.length = 0;
  mailFault.error = null;
  [admin, mentor] = [await makeUser(w.url, 'ADMIN'), await makeUser(w.url, 'MENTOR')];
  await Promise.all([givePassword(admin), givePassword(mentor)]);
});

const client = () => new Client(w.url);
const emailSignIn = (email, password = PASSWORD, portal = undefined) => client().call('POST', '/auth/sign-in/email', { email, password }, portal && { 'x-portal': portal });
const enter = async (email, password, portal) => {
  const c = client();
  const res = await c.call('POST', '/auth/sign-in/email', { email, password }, portal && { 'x-portal': portal });
  assert.equal(res.status, 200, res.text);
  return c;
};
const is = (res, status, code) => { assert.deepEqual([res.status, res.code], [status, code], res.text); return res; };
const askReset = (email) => client().post('/auth/request-password-reset', { email });
const reset = (token, newPassword = NEW_PASSWORD) => client().post('/auth/reset-password', { token, newPassword });
const tokenIn = (message) => /#token=([\w-]+)/.exec(message.text)[1];
/** The email has gone by the time the answer comes. */
function mailed(count = 1) {
  assert.equal(outbox.length, count);
  return outbox.at(-1);
}
/** A nodemailer error that names the address and the SMTP_URL, as a real one may. */
const smtpError = () => Object.assign(new Error('Invalid login for a.mentor@gmail.com'), {
  code: 'EAUTH', responseCode: 535, command: 'AUTH PLAIN',
  response: '535-5.7.8 Username and Password not accepted for a.mentor@gmail.com via smtps://a.mentor%40gmail.com:app-password@smtp.gmail.com:465',
});
const assertHidden = (text) => { for (const secret of ['a.mentor', 'app-password', 'gmail.com:465']) assert.ok(!text.includes(secret), text); };

describe('email sign-in', () => {
  test('a mentor and an Admin sign in, each on their own page', async () => {
    const m = await enter(mentor.user.email.toUpperCase(), PASSWORD, 'mentor');
    assert.deepEqual((await m.get('/me')).data, { id: mentor.user.id, name: mentor.user.name, role: 'MENTOR', language: 'bn', email: mentor.user.email });
    assert.equal((await (await enter(admin.user.email, PASSWORD, 'admin')).get('/admin/audit')).status, 200);
    for (const portal of [undefined, 'mentor', 'ADMIN']) is(await emailSignIn(admin.user.email, PASSWORD, portal), 403, 'WRONG_PORTAL');
    is(await emailSignIn(mentor.user.email, PASSWORD, 'admin'), 403, 'WRONG_PORTAL');
  });
  test("a child's hidden email is always refused, even with the right password", async () => {
    const child = await makeParticipant(w.url, mentor, await makeCycle());
    const sessions = await Session.countDocuments();
    for (const email of [child.user.email, ` ${child.user.email}`.trim().toUpperCase()]) is(await emailSignIn(email), 401, 'INVALID_EMAIL_OR_PASSWORD');
    assert.equal(await Session.countDocuments(), sessions);
    assert.equal((await client().childSignIn(child.user.username)).status, 200);
  });
  test('a refusal never says whether an account exists', async () => {
    const google = await makeUser(w.url, 'MENTOR'); // has no password
    const child = await makeParticipant(w.url, mentor, await makeCycle());
    const replies = await Promise.all([mentor.user.email, google.user.email, child.user.email, 'nobody@example.com'].map((e) => emailSignIn(e, 'wrong password')));
    for (const r of replies) is(r, 401, 'INVALID_EMAIL_OR_PASSWORD');
    assert.equal(new Set(replies.map((r) => r.code)).size, 1);
  });
  test('five wrong tries lock an email for 15 minutes, whether or not it exists', async () => {
    for (const email of [mentor.user.email, 'nobody@example.com']) {
      for (let i = 0; i < 5; i += 1) is(await emailSignIn(email, 'wrong password'), 401, 'INVALID_EMAIL_OR_PASSWORD');
      is(await emailSignIn(email.toUpperCase()), 429, 'LOCKED_OUT');
    }
    assert.equal(await AuditLog.countDocuments({ action: 'SIGN_IN_LOCKED' }), 1);
  });
  test('a suspended or revoked mentor is refused', async () => {
    for (const status of ['SUSPENDED', 'REVOKED']) {
      await MentorAuthorization.updateOne({ userId: mentor.user._id }, { status });
      is(await emailSignIn(mentor.user.email), 403, 'ACCESS_ENDED');
    }
  });
  test('signing up, and using a username plus email, stay impossible', async () => {
    assert.equal((await client().post('/auth/sign-up/email', { email: 'x@example.com', password: PASSWORD, name: 'X' })).status, 404);
    for (const path of ['change-password', 'set-password', 'change-email', 'update-user', 'verify-password']) assert.equal((await mentor.api.post(`/auth/${path}`, {})).status, 404, path);
    is(await client().childSignIn(mentor.user.email), 422, 'INVALID_USERNAME');
  });
});

describe('a forgotten password', () => {
  test('the link works once, ends every session and lifts a lock', async () => {
    for (let i = 0; i < 5; i += 1) await emailSignIn(mentor.user.email, 'wrong password');
    const answer = is(await askReset(mentor.user.email), 200);
    const message = mailed();
    assert.equal(message.to, mentor.user.email);
    assert.ok(message.text.includes(`${w.config.APP_ORIGIN}/reset-password#token=`));
    const token = tokenIn(message);
    assert.ok(!answer.text.includes(token));
    const saved = await verifications().findOne({ value: mentor.user.id });
    assert.ok(!JSON.stringify(saved).includes(token), 'only a hash is stored');
    assert.ok(Math.abs(saved.expiresAt - Date.now() - 3_600_000) < 60_000);
    assert.equal((await reset(token)).status, 200);
    assert.equal((await mentor.api.get('/enrollments')).status, 401);
    is(await reset(token, 'a third password'), 400, 'INVALID_TOKEN');
    await enter(mentor.user.email, NEW_PASSWORD);
    is(await emailSignIn(mentor.user.email, PASSWORD), 401, 'INVALID_EMAIL_OR_PASSWORD');
    assert.ok(await AuditLog.exists({ action: 'PASSWORD_RESET', targetId: mentor.user.id }));
    assert.match((await Account.findOne({ userId: mentor.user._id })).password, /^\$argon2id\$/);
  });
  test('the answer is the same for everyone, and only those with access get an email', async () => {
    const child = await makeParticipant(w.url, mentor, await makeCycle());
    const suspended = await makeUser(w.url, 'MENTOR');
    await MentorAuthorization.updateOne({ userId: suspended.user._id }, { status: 'SUSPENDED' });
    const outsider = await makeUser(w.url, 'ADMIN', { email: 'outsider@example.com' });
    const answers = [];
    for (const email of [mentor.user.email, 'nobody@example.com', child.user.email, suspended.user.email, outsider.user.email]) answers.push(is(await askReset(email), 200).text);
    assert.equal(new Set(answers).size, 1);
    assert.deepEqual(outbox.map((m) => m.to), [mentor.user.email]);
  });
  test('an expired link fails, a short password does not use one up, and one reset cancels the other links', async () => {
    await askReset(mentor.user.email);
    const first = tokenIn(mailed());
    await askReset(mentor.user.email);
    const second = tokenIn(mailed(2));
    is(await reset(first, 'short12'), 400, 'PASSWORD_TOO_SHORT');
    assert.equal((await reset(first)).status, 200);
    is(await reset(second), 400, 'INVALID_TOKEN');
    await askReset(mentor.user.email);
    const third = tokenIn(mailed(3));
    await verifications().updateMany({ value: mentor.user.id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    is(await reset(third), 400, 'INVALID_TOKEN');
  });
  test('asking again and again is refused, for an unknown address too', async () => {
    for (const email of [mentor.user.email, 'nobody@example.com']) {
      for (let i = 0; i < 3; i += 1) assert.equal((await askReset(email)).status, 200);
      is(await askReset(email), 429, 'TOO_MANY_REQUESTS');
    }
  });
  test('resetting opens no account whose access has ended', async () => {
    await askReset(mentor.user.email);
    const token = tokenIn(mailed());
    await MentorAuthorization.updateOne({ userId: mentor.user._id }, { status: 'REVOKED' });
    await reset(token);
    is(await emailSignIn(mentor.user.email, NEW_PASSWORD), 403, 'ACCESS_ENDED');
  });
  test('every answer waits for its email and takes the same time, and a failed email is logged without the address', async (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const timed = async (email) => { const start = Date.now(); is(await askReset(email), 200); return Date.now() - start; };
    const known = await timed(mentor.user.email);
    assert.equal(outbox.length, 1, 'sent before the answer');
    const unknown = await timed('nobody@example.com');
    mailFault.error = smtpError();
    const failed = await timed(mentor.user.email);
    for (const ms of [known, unknown, failed]) assert.ok(ms >= RESET_ANSWER_MS - 20 && ms < RESET_ANSWER_MS + 1500, `took ${ms} ms`);
    assert.equal(outbox.length, 1);
    const logged = errors.mock.calls.map((c) => c.arguments.join(' ')).join('\n');
    assert.match(logged, /Reset email failed.*EAUTH.*535/);
    assertHidden(logged);
  });
  test('emails are in both languages, and a name cannot add HTML', () => {
    const link = 'https://a.example/reset-password#token=x';
    for (const m of [resetEmail({ link }), welcomeEmail({ name: '<img src=x>', link })]) {
      assert.match(m.html, /lang="bn"/); assert.match(m.html, /lang="en"/);
      assert.ok(m.html.includes(link) && !m.html.includes('<img'));
    }
  });
});

describe('the Admin tests email', () => {
  test('a test email goes to the Admin themself, and only an Admin may send one', async () => {
    const res = await admin.api.post('/admin/test-email');
    assert.deepEqual([res.status, res.data], [200, { to: admin.user.email }]);
    assert.deepEqual(outbox.map((m) => m.to), [admin.user.email]);
    is(await mentor.api.post('/admin/test-email'), 403, 'FORBIDDEN');
    assert.equal((await client().post('/admin/test-email')).status, 401);
    assert.equal(outbox.length, 1);
  });
  test('a failure shows what the mail server said, without the address or the password', async (t) => {
    t.mock.method(console, 'error', () => {});
    mailFault.error = smtpError();
    const res = is(await admin.api.post('/admin/test-email'), 502, 'EMAIL_FAILED');
    assert.deepEqual([res.details.code, res.details.responseCode], ['EAUTH', 535]);
    assert.match(res.details.message, /Username and Password not accepted/);
    assertHidden(res.text);
  });
  test('a welcome that fails is awaited and reported, and can be sent again', async (t) => {
    t.mock.method(console, 'error', () => {});
    mailFault.error = smtpError();
    const { data } = await admin.api.post('/admin/mentors', { email: 'late@example.com', name: 'Late Mentor' });
    assert.equal(data.emailSent, false);
    mailFault.error = smtpError();
    assertHidden(is(await admin.api.post(`/admin/mentors/${data.id}/welcome`), 502, 'EMAIL_FAILED').text);
    assert.equal((await admin.api.post(`/admin/mentors/${data.id}/welcome`)).status, 200);
    assert.deepEqual(outbox.map((m) => m.to), ['late@example.com']);
  });
  test('without SMTP_URL the Admin is told that nothing is sent', async () => {
    await assert.rejects(sendTestEmail({ NODE_ENV: 'production' }, 'a@example.com'), { status: 503, code: 'EMAIL_NOT_CONFIGURED' });
    assert.equal(outbox.length, 0);
    assert.deepEqual(mailError(undefined), { code: 'UNKNOWN', responseCode: null, message: '' });
  });
});

describe('the Admin sets a mentor\'s password', () => {
  const GIVEN = 'given by admin';
  const authorizeWith = (password = GIVEN, email = 'set@example.com') => admin.api.post('/admin/mentors', { email, name: 'Set Mentor', password });
  const setFor = (id, password) => admin.api.put(`/admin/mentors/${id}/password`, { password });
  const neverShown = async (...texts) => {
    for (const text of texts) for (const secret of [GIVEN, NEW_PASSWORD, 'replaced by admin']) assert.ok(!text.includes(secret), text);
    const stored = JSON.stringify(await AuditLog.find().lean());
    for (const secret of [GIVEN, NEW_PASSWORD, 'replaced by admin']) assert.ok(!stored.includes(secret));
  };

  test('authorized with a password, the mentor signs in by email and by Google; the email failing changes nothing', async (t) => {
    const logs = [t.mock.method(console, 'error', () => {}), t.mock.method(console, 'info', () => {}), t.mock.method(console, 'log', () => {})];
    mailFault.error = smtpError();
    const res = is(await authorizeWith(), 200);
    assert.equal(res.data.emailSent, false);
    const c = await enter('set@example.com', GIVEN);
    assert.equal((await c.get('/me')).data.role, 'MENTOR');
    assert.equal((await googleSignIn(w.url, w.config.APP_ORIGIN, 'set@example.com')).error, null);
    assert.ok(await AuditLog.exists({ action: 'MENTOR_AUTHORIZED', 'details.passwordSet': true }));
    await neverShown(res.text, ...logs.flatMap((m) => m.mock.calls.map((call) => call.arguments.join(' '))));
  });
  test('a replaced password ends the old one and every session; only the Admin may set it', async (t) => {
    const logs = [t.mock.method(console, 'error', () => {}), t.mock.method(console, 'info', () => {})];
    const { id } = (await authorizeWith()).data;
    const c = await enter('set@example.com', GIVEN);
    is(await setFor(id, 'short'), 400, 'INVALID_INPUT');
    const res = is(await setFor(id, 'replaced by admin'), 200);
    assert.equal((await c.get('/me')).data, null); // signed out
    is(await emailSignIn('set@example.com', GIVEN), 401, 'INVALID_EMAIL_OR_PASSWORD');
    await enter('set@example.com', 'replaced by admin');
    assert.ok(await AuditLog.exists({ action: 'MENTOR_PASSWORD_SET', actorId: admin.user._id, targetId: id }));
    is(await mentor.api.put(`/admin/mentors/${id}/password`, { password: 'by a mentor' }), 403, 'FORBIDDEN');
    is(await setFor(admin.user.id, 'not for admins'), 404, 'NOT_FOUND');
    await neverShown(res.text, ...logs.flatMap((m) => m.mock.calls.map((call) => call.arguments.join(' '))));
  });
  test('an existing mentor without a password gets one; they change it themselves from Profile', async () => {
    const other = await makeUser(w.url, 'MENTOR');
    is(await setFor(other.user.id, GIVEN), 200);
    const c = await enter(other.user.email, GIVEN);
    is(await c.post('/me/password', { currentPassword: GIVEN, newPassword: NEW_PASSWORD }), 200);
    is(await emailSignIn(other.user.email, GIVEN), 401, 'INVALID_EMAIL_OR_PASSWORD');
    await enter(other.user.email, NEW_PASSWORD);
  });
  test('a suspended or revoked mentor still cannot sign in with the password', async () => {
    const { id } = (await authorizeWith()).data;
    for (const [path, body] of [['suspend', { suspended: true }], ['revoke', { reason: 'Left' }]]) {
      is(await admin.api.post(`/admin/mentors/${id}/${path}`, body), 200);
      is(await setFor(id, 'replaced by admin'), 200);
      assert.equal((await emailSignIn('set@example.com', 'replaced by admin')).status, 403);
    }
  });
});

describe('the Admin helps a mentor', () => {
  const authorize = async (email = 'new@example.com') => (await admin.api.post('/admin/mentors', { email, name: 'New Mentor' }));
  test('a new mentor gets a welcome link that lasts 24 hours and sets a password', async () => {
    const { data } = await authorize();
    assert.equal(data.emailSent, true);
    const message = mailed();
    assert.deepEqual([message.to, /New Mentor/.test(message.text)], ['new@example.com', true]);
    const { expiresAt } = await verifications().findOne({ value: data.id });
    assert.ok(Math.abs(expiresAt - Date.now() - 24 * 3_600_000) < 60_000);
    assert.equal((await reset(tokenIn(message))).status, 200);
    const c = await enter('new@example.com', NEW_PASSWORD);
    assert.equal((await c.get('/me')).data.role, 'MENTOR');
    const google = await googleSignIn(w.url, w.config.APP_ORIGIN, 'new@example.com'); // Google still works beside it
    assert.equal(google.error, null);
  });
  test('the Admin sends the welcome again or starts a reset, and both are audited', async () => {
    const { id } = (await authorize()).data;
    for (const path of ['welcome', 'password']) assert.equal((await admin.api.post(`/admin/mentors/${id}/${path}`)).status, 200);
    assert.equal(outbox.length, 3);
    const actions = (await AuditLog.find({ targetId: id }).sort({ _id: 1 })).map((a) => a.action);
    assert.deepEqual(actions, ['MENTOR_AUTHORIZED', 'MENTOR_WELCOMED', 'MENTOR_WELCOMED', 'MENTOR_RESET_SENT']);
    assert.doesNotMatch(JSON.stringify(await AuditLog.find().lean()), /new@example|token/);
  });
  test('only the Admin, and only for a mentor with access', async () => {
    const child = await makeParticipant(w.url, mentor, await makeCycle());
    for (const p of [mentor, child]) for (const path of ['welcome', 'password']) assert.equal((await p.api.post(`/admin/mentors/${mentor.user.id}/${path}`)).status, 403);
    for (const id of [child.user.id, admin.user.id]) is(await admin.api.post(`/admin/mentors/${id}/password`), 404, 'NOT_FOUND');
    await MentorAuthorization.updateOne({ userId: mentor.user._id }, { status: 'REVOKED' });
    is(await admin.api.post(`/admin/mentors/${mentor.user.id}/password`), 422, 'MENTOR_NOT_ACTIVE');
    assert.equal(outbox.length, 0);
  });
});

describe('changing your own password', () => {
  const change = (api, currentPassword, newPassword = NEW_PASSWORD) => api.post('/me/password', { currentPassword, newPassword });
  test('needs the current one, keeps this device and signs out the others', async () => {
    const [here, there] = [await enter(mentor.user.email, PASSWORD), await enter(mentor.user.email, PASSWORD)];
    is(await change(here, 'wrong password'), 400, 'WRONG_PASSWORD');
    is(await change(here, PASSWORD, 'short12'), 400, 'INVALID_INPUT');
    const done = is(await change(here, PASSWORD), 200);
    assert.doesNotMatch(done.text, /password/i);
    assert.equal((await here.get('/enrollments')).status, 200);
    assert.equal((await there.get('/enrollments')).status, 401);
    await enter(mentor.user.email, NEW_PASSWORD);
  });
  test('cannot be guessed at, and is refused to children, Google-only users and visitors', async () => {
    const child = await makeParticipant(w.url, mentor, await makeCycle());
    is(await change(child.api, PASSWORD), 403, 'FORBIDDEN');
    is(await change(client(), PASSWORD), 401, 'SIGN_IN_REQUIRED');
    is(await change((await makeUser(w.url, 'MENTOR')).api, PASSWORD), 409, 'NO_PASSWORD');
    for (let i = 0; i < 5; i += 1) is(await change(mentor.api, 'wrong password'), 400, 'WRONG_PASSWORD');
    is(await change(mentor.api, PASSWORD), 429, 'LOCKED_OUT');
  });
});

describe('only ADMIN_EMAILS may be Admins', () => {
  const OUTSIDER = 'outsider@example.com';
  test('1. set-admin refuses anyone else', async () => {
    await assert.rejects(setAdmin({ email: OUTSIDER, name: 'X' }, w.config), /NOT_IN_ADMIN_EMAILS/);
    assert.equal(await User.countDocuments({ email: OUTSIDER }), 0);
  });
  test('2. signing in is refused, by password and by Google', async () => {
    const outsider = await makeUser(w.url, 'ADMIN', { email: OUTSIDER });
    await givePassword(outsider);
    is(await emailSignIn(OUTSIDER, PASSWORD, 'admin'), 403, 'ACCESS_ENDED');
    assert.equal((await googleSignIn(w.url, w.config.APP_ORIGIN, OUTSIDER, { portal: 'admin' })).error, 'ACCESS_ENDED');
  });
  test('3. every request is refused, the moment they are taken off the list', async () => {
    assert.equal((await admin.api.get('/admin/audit')).status, 200);
    const shorter = await w.with({ ADMIN_EMAILS: ['owner@example.com'] });
    const same = new Client(shorter, admin.api.cookie);
    assert.equal((await same.get('/admin/audit')).status, 401);
    assert.equal((await same.get('/me')).data, null);
    assert.equal(await mayUse(admin.user, { ADMIN_EMAILS: [] }), false);
  });
  test('4. production does not start without the list or email', () => {
    const good = { ...AUTH_ENV, NODE_ENV: 'production', MONGODB_URI: 'x', APP_ORIGIN: 'https://a.example', ADMIN_EMAILS: ' Owner@Example.com , two@example.com', SMTP_URL: 'smtps://u:p@smtp.example.com', MAIL_FROM: 'a@example.com', CRON_SECRET: 'c'.repeat(32), PROXY_SECRET: 'p'.repeat(32), PRAYER_LAT: '22.5', PRAYER_LNG: '92.2' };
    assert.deepEqual(loadConfig(good).ADMIN_EMAILS, ['owner@example.com', 'two@example.com']);
    for (const name of ['ADMIN_EMAILS', 'SMTP_URL', 'MAIL_FROM']) for (const value of [undefined, '']) assert.throws(() => loadConfig({ ...good, [name]: value }), new RegExp(name));
    assert.throws(() => loadConfig({ ...good, ADMIN_EMAILS: 'not-an-email' }), /ADMIN_EMAILS/);
    assert.deepEqual(loadConfig({ ...good, NODE_ENV: 'development', ADMIN_EMAILS: '' }).ADMIN_EMAILS, []);
  });
  test('set-admin sets a password, and running it again resets it', async () => {
    const owner = { email: 'owner@example.com', name: 'Owner' };
    await setAdmin({ ...owner, password: PASSWORD }, w.config);
    const c = await enter(owner.email, PASSWORD, 'admin');
    await setAdmin(owner, w.config); // no password given: nothing changes
    assert.equal((await c.get('/admin/audit')).status, 200);
    const log = await AuditLog.find({ action: 'ADMIN_SET' }).lean();
    await setAdmin({ ...owner, password: NEW_PASSWORD }, w.config);
    assert.equal((await c.get('/admin/audit')).status, 401);
    is(await emailSignIn(owner.email, PASSWORD, 'admin'), 401, 'INVALID_EMAIL_OR_PASSWORD');
    await enter(owner.email, NEW_PASSWORD, 'admin');
    await assert.rejects(setAdmin({ ...owner, password: 'short12' }, w.config), /INVALID_INPUT/);
    assert.doesNotMatch(JSON.stringify(log), /correct horse/);
  });
});
