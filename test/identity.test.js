// The sign-in gate, set-admin, children's logins and the lockout.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import mongoose from 'mongoose';
import { Account, AuditLog, Session, User, ConsentRecord, Enrollment, MentorAuthorization, Participant, SignInLock } from '../src/models/index.js';
import { mayUse } from '../src/services/access.js';
import { setAdmin } from '../src/services/admins.js';
import { createChildLogin, resetChildPassword } from '../src/services/childLogins.js';
import { assertNotLocked } from '../src/services/lockout.js';
import { googleSignIn } from './fakeGoogle.js';
import { makeCycle, makeParticipant, makeUser, PASSWORD, startWorld, today } from './helpers.js';

const ADMIN = 'owner@example.com';
const MENTOR = 'teacher@example.com';
const NEW_PASSWORD = 'another password';
let w;
before(async () => { w = await startWorld(); });
after(() => w.stop());
beforeEach(async () => { await w.reset(); await mongoose.connection.collection('users').deleteMany({}); });

const google = (email, options) => googleSignIn(w.url, w.config.APP_ORIGIN, email, options);
const admin = () => setAdmin({ email: ADMIN, name: 'Owner' }, w.config);
async function mentor(status = 'AUTHORIZED', user = {}) {
  const made = await User.create({ role: 'MENTOR', status: 'ACTIVE', name: 'Teacher', email: MENTOR, emailVerified: true, ...user });
  if (status) await MentorAuthorization.create({ userId: made._id, email: MENTOR, status, authorizedAt: new Date() });
  return made;
}
const refusedWith = async (code, email, options) => {
  const before = await Session.countDocuments();
  const res = await google(email, options);
  assert.deepEqual([res.error, res.cookie], [code, undefined]);
  assert.equal(await Session.countDocuments(), before);
  return res;
};
const childSignIn = async (username, password = PASSWORD) => {
  const res = await fetch(`${w.url}/auth/sign-in/username`, { method: 'POST', headers: { 'content-type': 'application/json', origin: w.config.APP_ORIGIN }, body: JSON.stringify({ username, password }) });
  return { status: res.status, code: (await res.json().catch(() => null))?.code };
};

describe('set-admin', () => {
  test('creates an Admin with a verified email and no password, and is audited', async () => {
    const { user, outcome } = await setAdmin({ email: ' Owner@Example.com ', name: 'Owner' }, w.config);
    assert.deepEqual([outcome, user.email, user.role, user.status, user.emailVerified], ['CREATED', ADMIN, 'ADMIN', 'ACTIVE', true]);
    assert.equal(await Account.countDocuments(), 0);
    assert.ok(await AuditLog.exists({ action: 'ADMIN_SET', targetId: user.id, actorRole: 'SYSTEM' }));
  });
  test('running it again updates the same record', async () => {
    const first = await admin();
    await User.updateOne({ _id: first.user._id }, { status: 'SUSPENDED' });
    await Account.create({ userId: first.user._id, providerId: 'credential', accountId: first.user.id, password: 'x' });
    const { user, outcome } = await setAdmin({ email: ADMIN, name: 'Renamed' }, w.config);
    assert.deepEqual([outcome, user.id, user.name, user.status], ['UPDATED', first.user.id, 'Renamed', 'ACTIVE']);
    assert.deepEqual([await User.countDocuments(), await Account.countDocuments()], [1, 1]); // and keeps the password
  });
  test('an Admin from before BetterAuth is converted, not duplicated', async () => {
    const users = mongoose.connection.collection('users');
    const { insertedId } = await users.insertOne({ role: 'ADMIN', loginId: ADMIN, name: 'Old', passwordHash: 'x', totpSecret: 'x' });
    const { user, outcome } = await admin();
    assert.deepEqual([outcome, user.id], ['CONVERTED', String(insertedId)]); // the same id, so history stays theirs
    assert.equal(await users.countDocuments(), 0);
    const raw = await mongoose.connection.collection('user').findOne({ email: ADMIN });
    assert.ok(!('passwordHash' in raw) && !('totpSecret' in raw));
    assert.equal((await google(ADMIN, { portal: 'admin' })).error, null);
  });
  test('refuses a mentor, a revoked mentor, a child and nonsense', async () => {
    await mentor('REVOKED');
    await User.create({ role: 'PARTICIPANT', name: 'Child', email: 'abc@child.salah40.invalid', username: 'kid' });
    await mongoose.connection.collection('users').insertOne({ role: 'MENTOR', loginId: 'old@example.com', name: 'Old' });
    for (const email of [MENTOR, 'abc@child.salah40.invalid', 'new@child.salah40.invalid', 'old@example.com']) await assert.rejects(setAdmin({ email, name: 'X' }, { ADMIN_EMAILS: [email] }), /EMAIL_IN_USE/);
    for (const bad of [{ email: 'x', name: 'X' }, { email: ADMIN }, {}]) await assert.rejects(setAdmin(bad, w.config), /INVALID_INPUT/);
    assert.equal(await User.countDocuments({ role: 'ADMIN' }), 0);
    assert.equal((await User.findOne({ email: MENTOR })).role, 'MENTOR');
  });
});

describe('the sign-in gate', () => {
  test('an unknown or unverified Google account is refused, and nothing is saved', async () => {
    await refusedWith('signup_disabled', 'stranger@example.com');
    await refusedWith('signup_disabled', 'stranger@example.com', { portal: 'admin' });
    await mentor();
    await refusedWith('account_not_linked', MENTOR, { email_verified: false });
    assert.deepEqual([await User.countDocuments(), await Account.countDocuments()], [1, 0]);
    const log = await AuditLog.find({ action: 'SIGN_IN_REFUSED' }).lean();
    assert.equal(log.length, 3);
    assert.doesNotMatch(JSON.stringify(log), /example\.com/);
  });
  test('an Admin signs in through the admin portal only', async () => {
    const { user } = await admin();
    for (const portal of [undefined, 'mentor', 'ADMIN']) await refusedWith('WRONG_PORTAL', ADMIN, { portal });
    const res = await google(ADMIN, { portal: 'admin' });
    assert.deepEqual([res.error, res.path], [null, '/']);
    assert.ok(res.cookie);
    const { expiresAt } = await Session.findOne({ userId: user._id });
    assert.ok(Math.abs(expiresAt - Date.now() - 12 * 3_600_000) < 60_000);
    assert.equal(await AuditLog.countDocuments({ action: 'SIGN_IN_REFUSED', targetId: user.id }), 3);
  });
  test('a Mentor signs in through the public page only', async () => {
    await mentor();
    await refusedWith('WRONG_PORTAL', MENTOR, { portal: 'admin' });
    assert.ok((await google(MENTOR.toUpperCase())).cookie);
    const { expiresAt } = await Session.findOne();
    assert.ok(Math.abs(expiresAt - Date.now() - 7 * 24 * 3_600_000) < 60_000);
  });
  for (const status of [null, 'SUSPENDED', 'REVOKED']) {
    test(`a Mentor whose registry says ${status ?? 'nothing'} is refused`, async () => {
      const user = await mentor(status);
      await refusedWith('ACCESS_ENDED', MENTOR);
      assert.ok(await AuditLog.exists({ action: 'SIGN_IN_REFUSED', targetId: user.id, outcome: 'REFUSED', 'details.code': 'ACCESS_ENDED' }));
    });
  }
  test('authorization must match both the person and the email', async () => {
    const user = await mentor();
    await MentorAuthorization.updateOne({ userId: user._id }, { email: 'other@example.com' });
    await refusedWith('ACCESS_ENDED', MENTOR);
  });
  test('suspended and not yet active users are refused', async () => {
    const { user } = await admin();
    await mentor();
    for (const status of ['SUSPENDED', 'INVITED']) {
      await User.updateMany({}, { status });
      await refusedWith('ACCESS_ENDED', ADMIN, { portal: 'admin' });
      await refusedWith('ACCESS_ENDED', MENTOR);
    }
    assert.equal(await mayUse(await User.findById(user._id), w.config), false);
  });
  test('revoked while at Google: refused on return', async () => {
    const user = await mentor();
    await refusedWith('ACCESS_ENDED', MENTOR, { meanwhile: () => MentorAuthorization.updateOne({ userId: user._id }, { status: 'REVOKED' }) });
  });
  test('a session older than the authorization is refused', async () => {
    const user = await mentor();
    const { authorizedAt } = await MentorAuthorization.findOne();
    assert.equal(await mayUse(user, w.config, { createdAt: new Date(authorizedAt.getTime() - 1) }), false);
    assert.equal(await mayUse(user, w.config, { createdAt: authorizedAt }), true);
    assert.equal(await mayUse(user, w.config), true);
  });
  test('cancelling at Google returns with an error and no session', async () => refusedWith('access_denied', MENTOR, { error: 'access_denied' }));
  test('a role in the Google profile changes nothing', async () => {
    const user = await mentor();
    await google(MENTOR, { role: 'ADMIN' });
    assert.equal((await User.findById(user._id)).role, 'MENTOR');
  });
});

describe("children's logins", () => {
  let teacher; let other; let child; let cycle;
  const login = { username: 'Rahim.1', password: PASSWORD, consent: true };
  const create = (data = {}, who = teacher, c = child) => createChildLogin(who.user, c.enrollment.id, { ...login, ...data }, w.config);
  const reset = (password = NEW_PASSWORD, who = teacher) => resetChildPassword(who.user, child.enrollment.id, password);
  const fresh = async (extra = {}) => {
    const made = await makeParticipant(w.url, teacher, cycle, { consentStatus: 'NONE', ...extra });
    await Participant.updateOne({ _id: made.participant._id }, { $unset: { userId: 1 } });
    await User.deleteOne({ _id: made.user._id });
    await Account.deleteMany({ userId: made.user._id });
    return made;
  };
  beforeEach(async () => {
    teacher = await makeUser(w.url, 'MENTOR');
    other = await makeUser(w.url, 'MENTOR');
    cycle = await makeCycle();
    child = await fresh();
  });
  const theChild = () => Participant.findById(child.participant._id);

  test('the mentor ticks consent and the child can sign in', async () => {
    assert.deepEqual(await create(), { username: 'rahim.1' });
    assert.equal((await childSignIn('RAHIM.1')).status, 200);
    const participant = await theChild();
    const user = await User.findById(participant.userId);
    assert.deepEqual([participant.consentStatus, user.role, user.status], ['GRANTED', 'PARTICIPANT', 'ACTIVE']);
    assert.match(user.email, /^[0-9a-f]{32}@child\.salah40\.invalid$/);
    assert.match((await Account.findOne({ userId: user._id })).password, /^\$argon2id\$/);
    const record = await ConsentRecord.findOne();
    assert.deepEqual([record.method, record.consentDate, String(record.recordedBy)], ['MENTOR_CONFIRMED', today(), teacher.user.id]);
    for (const action of ['CONSENT_GRANTED', 'CHILD_LOGIN_CREATED']) assert.ok(await AuditLog.exists({ action, actorId: teacher.user._id, targetId: participant.id }));
  });
  test('without the tick nothing happens', async () => {
    for (const consent of [false, undefined, 'true', 1]) await assert.rejects(create({ consent }), /CONSENT_REQUIRED/);
    assert.deepEqual([(await theChild()).consentStatus, await ConsentRecord.countDocuments()], ['NONE', 0]);
  });
  test('consent the Admin recorded as withdrawn stays withdrawn', async () => {
    await Participant.updateOne({ _id: child.participant._id }, { consentStatus: 'WITHDRAWN' });
    await assert.rejects(create(), /CONSENT_WITHDRAWN/);
    assert.equal(await Account.countDocuments(), 0);
  });
  test('the username is not the real name, and is well formed', async () => {
    await Participant.updateOne({ _id: child.participant._id }, { displayName: 'Rahim Uddin' });
    for (const username of ['rahimuddin', 'Rahim.Uddin', 'RAHIM_UDDIN']) await assert.rejects(create({ username }), /USERNAME_IS_REAL_NAME/);
    for (const username of ['ab', 'a b c', 'রহিম', 'x'.repeat(31), undefined, { $ne: null }]) await assert.rejects(create({ username }), /INVALID_INPUT/);
    for (const password of ['short', 'x'.repeat(129), undefined, { $ne: null }]) await assert.rejects(create({ password }), /INVALID_INPUT/);
  });
  test('a username in use is refused, and leaves nothing behind', async () => {
    await create();
    const second = await fresh();
    await assert.rejects(create({ username: 'RAHIM.1' }, teacher, second), /USERNAME_TAKEN/);
    const { userId, consentStatus } = await Participant.findById(second.participant._id);
    assert.deepEqual([userId, consentStatus], [undefined, 'NONE']);
    assert.equal(await Account.countDocuments({ providerId: 'credential' }), 1);
    await assert.rejects(create({ username: 'again' }), /ALREADY_EXISTS/);
  });
  test('if linking the profile fails, the new user is gone too', async () => {
    const results = await Promise.allSettled(['one', 'two', 'three'].map((name) => create({ username: `rahim.${name}` })));
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected', 'rejected']);
    assert.equal(await User.countDocuments({ participantId: child.participant._id }), 1);
    assert.equal(await Account.countDocuments({ providerId: 'credential' }), 1);
    assert.equal(await ConsentRecord.countDocuments(), 1);
  });
  test('any mentor, never the Admin or a child; any cycle of theirs', async () => {
    const boss = await makeUser(w.url, 'ADMIN');
    for (const who of [boss, child]) await assert.rejects(create({}, who), /NOT_FOUND/);
    await create({}, other); // not the one who added the child
    for (const who of [boss, child]) await assert.rejects(reset(NEW_PASSWORD, who), /NOT_FOUND/);
    const later = await makeCycle(-3);
    await Enrollment.create({ participantId: child.participant._id, cycleId: later._id, mentorId: other.user._id, enrolledOn: later.startDate });
    await reset(); // from the earlier cycle's page too
    assert.equal((await childSignIn('rahim.1', NEW_PASSWORD)).status, 200);
  });
  test('an archived child gets no login', async () => {
    await Participant.updateOne({ _id: child.participant._id }, { archivedAt: new Date() });
    await assert.rejects(create(), /NOT_FOUND/);
  });
  test('a reset replaces the password, signs the child out and lifts a lock', async () => {
    await assert.rejects(reset(), /NO_LOGIN/);
    await create();
    await childSignIn('rahim.1');
    const { userId } = await theChild();
    assert.equal(await Session.countDocuments({ userId }), 1);
    for (let i = 0; i < 5; i += 1) await childSignIn('rahim.1', 'wrong');
    assert.equal((await childSignIn('rahim.1')).code, 'LOCKED_OUT');
    await reset();
    assert.equal(await Session.countDocuments({ userId }), 0);
    assert.equal((await childSignIn('rahim.1')).status, 401);
    assert.equal((await childSignIn('rahim.1', NEW_PASSWORD)).status, 200);
    assert.ok(await AuditLog.exists({ action: 'CHILD_PASSWORD_RESET', actorId: teacher.user._id }));
  });
  test('a password is never returned, logged or stored readably', async (t) => {
    const printed = ['log', 'info', 'warn', 'error'].map((m) => t.mock.method(console, m, () => {}).mock);
    const results = [await create(), await reset()];
    await childSignIn('rahim.1', 'wrong');
    const everything = JSON.stringify([results, printed.map((m) => m.calls.map((c) => c.arguments)), await AuditLog.find().lean(), await User.find().lean(), await Account.find().lean(), await SignInLock.find().lean()]);
    for (const secret of [PASSWORD, NEW_PASSWORD]) assert.ok(!everything.includes(secret));
  });
  test('a suspended child is refused', async () => {
    await create();
    await User.updateOne({ username: 'rahim.1' }, { status: 'SUSPENDED' });
    assert.deepEqual(await childSignIn('rahim.1'), { status: 403, code: 'ACCESS_ENDED' });
    const { userId } = await theChild();
    assert.equal(await Session.countDocuments({ userId }), 0);
  });
});

describe('the lockout', () => {
  const fail = async (n, name = 'rahim') => { for (let i = 0; i < n; i += 1) assert.equal((await childSignIn(name, 'wrong')).status, 401); };
  beforeEach(async () => {
    const { _id, id } = await User.create({ role: 'PARTICIPANT', status: 'ACTIVE', name: 'Rahim', email: 'r@child.salah40.invalid', username: 'rahim' });
    const { hashPassword } = await import('../src/crypto.js');
    await Account.create({ userId: _id, providerId: 'credential', accountId: id, password: await hashPassword(PASSWORD) });
  });
  test('five failures lock the account for fifteen minutes, even for the right password', async () => {
    await fail(5);
    assert.deepEqual(await childSignIn('rahim'), { status: 429, code: 'LOCKED_OUT' });
    assert.deepEqual(await childSignIn(' RAHIM '), { status: 429, code: 'LOCKED_OUT' });
    const { expiresAt } = await SignInLock.findOne();
    assert.ok(Math.abs(expiresAt - Date.now() - 15 * 60_000) < 10_000);
    assert.equal(await AuditLog.countDocuments({ action: 'SIGN_IN_LOCKED' }), 1);
    await SignInLock.updateOne({}, { expiresAt: new Date(Date.now() - 1) });
    assert.equal((await childSignIn('rahim')).status, 200);
  });
  test('a success clears the count', async () => {
    await fail(4);
    assert.equal((await childSignIn('rahim')).status, 200);
    await fail(4);
    assert.equal((await childSignIn('rahim')).status, 200);
  });
  test('waiting does not extend a lock', async () => {
    await fail(5);
    const { expiresAt } = await SignInLock.findOne();
    await childSignIn('rahim', 'wrong');
    assert.deepEqual((await SignInLock.findOne()).expiresAt, expiresAt);
  });
  test('an unknown username locks the same way, so a lock reveals nothing', async () => {
    await fail(5, 'nobody');
    assert.equal((await childSignIn('nobody')).code, 'LOCKED_OUT');
    assert.equal((await childSignIn('rahim')).status, 200);
  });
  test('parallel guesses get no extra tries', async () => {
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => assertNotLocked('parallel')));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 5);
  });
  test('nobody can ask which usernames exist', async () => {
    const res = await fetch(`${w.url}/auth/is-username-available`, { method: 'POST', headers: { 'content-type': 'application/json', origin: w.config.APP_ORIGIN }, body: '{"username":"rahim"}' });
    assert.equal(res.status, 404);
  });
});
