// Admin-controlled mentor authorization and role-based sign-in. Numbers match the owner's required tests.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { AttendanceRequest, AuditLog, MentorAuthorization, OneTimeCode, PrayerRecord, Session, User } from '../src/models/index.js';
import { Client, entry, makeCycle, makeParticipant, makeUser, PASSWORD, signIn, startWorld, today, totpCode } from './helpers.js';

const EMAIL = 'new@example.com';
const NEW_PASSWORD = 'a brand new password';
let w; let admin; let mentor; let cycle; let child;
before(async () => { w = await startWorld(); });
after(() => w.stop());
beforeEach(async () => {
  await w.reset();
  admin = await makeUser(w.url, 'ADMIN', { totpEnabled: true });
  mentor = await makeUser(w.url, 'MENTOR', { totpEnabled: true });
  cycle = await makeCycle();
  child = await makeParticipant(w.url, mentor, cycle);
});

const expect = (res, status, code) => {
  assert.equal(res.status, status, JSON.stringify(res));
  if (code) assert.equal(res.code, code);
  return res;
};
const login = (accountType, loginId, password = PASSWORD, c = new Client(w.url)) => c.post('/legacy-auth/login', { accountType, loginId, password });
const refused = async (...args) => expect(await login(...args), 401, 'SIGN_IN_FAILED');
const accept = (token, password = PASSWORD) => new Client(w.url).post('/legacy-auth/accept-invite', { token, password });
const invite = async (email = EMAIL) => {
  expect(await admin.api.post('/admin/mentors', { email, name: 'New' }), 200);
  return w.mail.at(-1).text.match(/#(\S+)/)[1];
};
const act = (id, what, data) => admin.api.post(`/admin/mentors/${id}/${what}`, data);
const revoke = (id = mentor.user.id) => act(id, 'revoke', { reason: 'Left the program' });
const listed = async (email) => (await admin.api.get('/admin/mentors')).data.find((m) => m.email === email);
const idOf = async (email = EMAIL) => (await listed(email))._id;
const register = (email, extra = {}) => new Client(w.url).post('/legacy-auth/register-tracker', { email, name: 'T', birthDate: '1990-01-01', password: PASSWORD, ...extra });
const attendance = () => `/enrollments/${child.enrollment.id}/attendance`;
const MENTOR_ROUTES = () => [
  ['GET', '/cycles'], ['GET', '/enrollments'], ['GET', '/requests'], ['GET', `/enrollments/${child.enrollment.id}/progress`],
  ['POST', attendance(), entry()], ['POST', '/participants', { displayName: 'X', birthDate: '2016-01-01', cycleId: cycle.id }],
  ['POST', `/requests/${cycle.id}/review`, { decision: 'ACCEPTED' }], ['PATCH', `/enrollments/${child.enrollment.id}/participant`, { displayName: 'X' }],
];

describe('required tests', () => {
  test('1. an unregistered email cannot sign in as Mentor', async () => refused('MENTOR', 'nobody@example.com'));

  test('2. an ordinary User cannot become a Mentor by choosing Mentor', async () => {
    expect(await register('tracker@example.com'), 200);
    for (const id of ['tracker@example.com', child.user.loginId]) for (const choice of ['MENTOR', 'ADMIN']) await refused(choice, id);
  });

  test('3. an authorized but unverified email cannot be used', async () => {
    await invite();
    await refused('MENTOR', EMAIL);
    // Even if the password and status were somehow set, verification is still missing.
    const { passwordHash } = await User.findById(mentor.user._id);
    const user = await User.findOneAndUpdate({ loginId: EMAIL }, { status: 'ACTIVE', passwordHash }, { returnDocument: 'after' });
    await refused('MENTOR', EMAIL);
    expect(await (await signIn(w.url, user)).get('/enrollments'), 401);
  });

  test('4. a verified but unauthorized email cannot be used', async () => {
    await MentorAuthorization.deleteOne({ userId: mentor.user._id });
    assert.ok((await User.findById(mentor.user._id)).emailVerifiedAt);
    await refused('MENTOR', mentor.user.loginId);
    expect(await mentor.api.get('/enrollments'), 401);
  });

  test('5. an authorized and verified Mentor can sign in', async () => {
    const c = new Client(w.url);
    const { data } = expect(await login('MENTOR', mentor.user.loginId, PASSWORD, c), 200);
    assert.deepEqual([data.role, data.mfa], ['MENTOR', 'VERIFY']);
    expect(await c.get('/enrollments'), 403, 'MFA_REQUIRED');
    expect(await mentor.api.get('/enrollments'), 200);
  });

  test('6. a suspended Mentor is denied, and can be restored', async () => {
    expect(await act(mentor.user.id, 'suspend', { suspended: true }), 200);
    await refused('MENTOR', mentor.user.loginId);
    expect(await mentor.api.get('/enrollments'), 401);
    expect(await act(mentor.user.id, 'suspend', { suspended: true }), 409);
    expect(await act(mentor.user.id, 'suspend', { suspended: false }), 200);
    expect(await login('MENTOR', mentor.user.loginId), 200);
    expect(await mentor.api.get('/enrollments'), 401); // the old session stays dead
  });

  test('7. a revoked Mentor is denied, and cannot simply be restored', async () => {
    expect(await act(mentor.user.id, 'revoke', {}), 400);
    expect(await revoke(), 200);
    await refused('MENTOR', mentor.user.loginId);
    expect(await act(mentor.user.id, 'suspend', { suspended: false }), 409);
    expect(await act(mentor.user.id, 'invite'), 409);
    expect(await revoke(), 409);
  });

  test('8. signing in as User never gives Mentor permissions', async () => {
    for (const [choice, id] of [['USER', mentor.user.loginId], ['USER', admin.user.loginId], ['ADMIN', mentor.user.loginId], ['MENTOR', admin.user.loginId]]) await refused(choice, id);
    const c = new Client(w.url);
    assert.equal(expect(await login('USER', child.user.loginId, PASSWORD, c), 200).data.role, 'PARTICIPANT');
    expect(await c.get('/requests'), 403);
    expect(await c.post('/participants', { displayName: 'X', birthDate: '2016-01-01', cycleId: cycle.id }), 403);
  });

  test('9. manipulating the role from the browser changes nothing', async () => {
    expect(await new Client(w.url).post('/legacy-auth/login', { accountType: 'USER', role: 'MENTOR', loginId: child.user.loginId, password: PASSWORD }), 400);
    for (const accountType of ['Mentor', ['MENTOR'], { $ne: null }, '__proto__', undefined]) {
      expect(await new Client(w.url).post('/legacy-auth/login', { accountType, loginId: child.user.loginId, password: PASSWORD }), 400);
    }
    expect(await register('evil@example.com', { role: 'MENTOR' }), 400);
    expect(await child.api.patch('/legacy-auth/language', { language: 'en', role: 'MENTOR' }), 400);
    expect(await child.api.call('GET', '/requests', undefined, { 'x-role': 'MENTOR', 'x-account-type': 'MENTOR' }), 403);
    assert.equal((await User.findById(child.user._id)).role, 'PARTICIPANT');
  });

  for (const [name, stop] of [
    ['revocation', () => revoke()], ['suspension', () => act(mentor.user.id, 'suspend', { suspended: true })],
    // A session that somehow survived is still refused, because every request checks the registry.
    ['a registry change alone', () => MentorAuthorization.updateOne({ userId: mentor.user._id }, { status: 'REVOKED' })],
  ]) {
    test(`10. ${name} blocks every Mentor API at once`, async () => {
      for (const [method, path] of MENTOR_ROUTES().slice(0, 4)) expect(await mentor.api.call(method, path), 200);
      await stop();
      for (const [method, path, data] of MENTOR_ROUTES()) expect(await mentor.api.call(method, path, data), 401);
      assert.equal(await PrayerRecord.countDocuments(), 0);
    });
  }

  test('11. history survives revocation', async () => {
    expect(await mentor.api.post(attendance(), entry()), 200);
    const { id } = expect(await child.api.post(attendance(), entry({ prayer: 'ASR' })), 200).data;
    expect(await mentor.api.post(`/requests/${id}/review`, { decision: 'ACCEPTED' }), 200);
    const snapshot = async () => JSON.stringify([await PrayerRecord.find().lean(), await AttendanceRequest.find().lean(), await AuditLog.find({ actorId: mentor.user._id }).lean()]);
    const ranking = async () => (await admin.api.get(`/admin/cycles/${cycle.id}/ranking`)).data;
    const [before, rankedBefore] = [await snapshot(), await ranking()];
    expect(await revoke(), 200);
    assert.equal(await snapshot(), before);
    assert.deepEqual(await ranking(), rankedBefore);
    assert.ok((await PrayerRecord.find()).every((r) => r.verifiedBy.equals(mentor.user._id)));
    assert.equal((await User.findById(mentor.user._id)).name, mentor.user.name);
  });
});

describe('the mentor registry', () => {
  test('shows a pending, expired, then accepted invitation', async () => {
    await invite();
    assert.deepEqual([(await listed(EMAIL)).authorization, (await listed(EMAIL)).invitation], ['AUTHORIZED', 'PENDING']);
    await MentorAuthorization.updateOne({ email: EMAIL }, { inviteExpiresAt: new Date(0) });
    assert.equal((await listed(EMAIL)).invitation, 'EXPIRED');
    expect(await act(await idOf(), 'invite'), 200);
    assert.equal((await listed(EMAIL)).invitation, 'PENDING');
    expect(await accept(w.mail.at(-1).text.match(/#(\S+)/)[1]), 200);
    assert.equal((await listed(EMAIL)).invitation, 'ACCEPTED');
    expect(await act(await idOf(), 'invite'), 409);
  });
  test('a resent invitation replaces the old one, and goes only to the authorized address', async () => {
    const old = await invite();
    await act(await idOf(), 'invite');
    assert.deepEqual(w.mail.map((m) => m.to), [EMAIL, EMAIL]);
    expect(await accept(old), 401, 'INVALID_CODE');
  });
  test('an invitation dies when access is revoked, even if the link itself survived', async () => {
    const token = await invite();
    const codes = await OneTimeCode.find().lean();
    await revoke(await idOf());
    expect(await accept(token), 401);
    await OneTimeCode.insertMany(codes);
    await User.updateOne({ loginId: EMAIL }, { status: 'INVITED' });
    expect(await accept(token), 401);
    assert.equal((await User.findOne({ loginId: EMAIL })).emailVerifiedAt, undefined);
  });
  test('two people opening the same link: one wins', async () => {
    const token = await invite();
    const results = await Promise.all([accept(token), accept(token)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 401]);
  });
  test('history lists each step with who and why', async () => {
    await invite();
    const id = await idOf();
    await act(id, 'suspend', { suspended: true });
    await act(id, 'suspend', { suspended: false });
    await revoke(id);
    const { data } = expect(await admin.api.get(`/admin/mentors/${id}/history`), 200);
    assert.deepEqual(data.map((a) => a.action), ['MENTOR_REVOKED', 'ACCOUNT_REINSTATED', 'ACCOUNT_SUSPENDED', 'MENTOR_AUTHORIZED']);
    assert.deepEqual([data[0].reason, data[0].actorId.name], ['Left the program', admin.user.name]);
    assert.deepEqual(Object.keys(data[0].actorId).sort(), ['_id', 'name']);
  });
  test('only the Admin can use any of it', async () => {
    const id = mentor.user.id;
    for (const p of [mentor, child]) {
      for (const [method, path, data] of [['GET', ''], ['POST', '', { email: EMAIL, name: 'X' }], ['POST', `/${id}/revoke`, { reason: 'Testing' }], ['POST', `/${id}/suspend`, { suspended: false }], ['POST', `/${id}/invite`, {}], ['GET', `/${id}/history`]]) {
        expect(await p.api.call(method, `/admin/mentors${path}`, data), 403);
      }
    }
    expect(await revoke(child.user.id), 404);
    expect(await revoke(admin.user.id), 404);
  });
  test('it counts the children who need a new mentor, and they can be moved', async () => {
    const other = await makeUser(w.url, 'MENTOR', { totpEnabled: true });
    await revoke();
    assert.equal((await listed(mentor.user.loginId)).children, 1);
    const path = `/admin/enrollments/${child.enrollment.id}/mentor`;
    expect(await admin.api.patch(path, { mentorId: mentor.user.id }), 422, 'MENTOR_NOT_ACTIVE');
    expect(await admin.api.patch(path, { mentorId: other.user.id }), 200);
    expect(await other.api.post(attendance(), entry()), 200);
    assert.equal((await listed(mentor.user.loginId)).children, 0);
  });
});

describe('authorizing a revoked Mentor again', () => {
  test('needs a new verification and password, and keeps the same history', async () => {
    await User.updateOne({ _id: mentor.user._id }, { totpSecret: 'kept' });
    await revoke();
    const token = await invite(mentor.user.loginId);
    assert.equal((await listed(mentor.user.loginId)).invitation, 'PENDING');
    assert.equal((await User.findById(mentor.user._id)).passwordHash, undefined);
    await refused('MENTOR', mentor.user.loginId);
    // The existing authenticator is still required, so this is no way around it.
    assert.equal(expect(await accept(token, NEW_PASSWORD), 200).data.mfa, 'VERIFY');
    await refused('MENTOR', mentor.user.loginId, PASSWORD);
    expect(await login('MENTOR', mentor.user.loginId, NEW_PASSWORD), 200);
    assert.ok((await User.findOne({ loginId: mentor.user.loginId })).equals(mentor.user));
    assert.ok(await AuditLog.exists({ action: 'MENTOR_REAUTHORIZED', targetId: mentor.user.id }));
  });
  test('an authorized or suspended Mentor, or an Admin, cannot be added again', async () => {
    expect(await admin.api.post('/admin/mentors', { email: mentor.user.loginId, name: 'X' }), 409);
    await act(mentor.user.id, 'suspend', { suspended: true });
    expect(await admin.api.post('/admin/mentors', { email: mentor.user.loginId.toUpperCase(), name: 'X' }), 409);
    expect(await admin.api.post('/admin/mentors', { email: admin.user.loginId, name: 'X' }), 409);
  });
  test('a revoked Mentor cannot use password or authenticator recovery', async () => {
    await revoke();
    expect(await new Client(w.url).post('/legacy-auth/password/forgot', { email: mentor.user.loginId }), 200);
    await new Promise((r) => { setTimeout(r, 150); });
    assert.equal(w.mail.length, 0);
    assert.equal(await OneTimeCode.countDocuments(), 0);
  });
});

describe('one email with both a User and a Mentor account', () => {
  test('the two never mix', async () => {
    expect(await register(EMAIL), 200);
    const token = await invite(); // squatting on the email cannot block authorization
    await refused('MENTOR', EMAIL, PASSWORD); // the User password opens nothing
    const mentorClient = new Client(w.url);
    expect(await mentorClient.post('/legacy-auth/accept-invite', { token, password: NEW_PASSWORD }), 200);
    await refused('MENTOR', EMAIL, PASSWORD);
    await refused('USER', EMAIL, NEW_PASSWORD);
    assert.equal(expect(await login('MENTOR', EMAIL, NEW_PASSWORD), 200).data.role, 'MENTOR');
    const userClient = new Client(w.url);
    assert.equal(expect(await login('USER', EMAIL, PASSWORD, userClient), 200).data.role, 'TRACKER');
    expect(await userClient.get('/requests'), 403);
    await revoke(await idOf());
    expect(await mentorClient.get('/me').then((r) => ({ ...r, status: r.data === null ? 200 : 500 })), 200);
    expect(await login('USER', EMAIL, PASSWORD), 200); // the User account is untouched
  });
  test('registering as a User never creates a Mentor or touches the registry', async () => {
    const before = await MentorAuthorization.countDocuments();
    expect(await register('person@example.com'), 200);
    assert.equal(await MentorAuthorization.countDocuments(), before);
    assert.deepEqual((await User.find({ loginId: 'person@example.com' })).map((u) => u.role), ['TRACKER']);
  });
});

test('an Admin signs in only through the Admin choice', async () => {
  assert.equal(expect(await login('ADMIN', admin.user.loginId), 200).data.role, 'ADMIN');
});

test('a correct password on a refused Mentor account is logged', async () => {
  await MentorAuthorization.updateOne({ userId: mentor.user._id }, { status: 'REVOKED' });
  await refused('MENTOR', mentor.user.loginId);
  assert.ok(await AuditLog.exists({ action: 'SIGN_IN_REFUSED', targetId: mentor.user.id, outcome: 'REFUSED' }));
  assert.equal(await Session.countDocuments({ userId: mentor.user._id }), 1); // only the earlier test session
});

test('the whole journey: authorized, verified, second factor, working', async () => {
  const c = new Client(w.url);
  assert.equal(expect(await c.post('/legacy-auth/accept-invite', { token: await invite(), password: PASSWORD }), 200).data.mfa, 'SETUP');
  expect(await c.get('/enrollments'), 403, 'MFA_REQUIRED');
  const { secret } = (await c.post('/legacy-auth/mfa/setup')).data;
  expect(await c.post('/legacy-auth/mfa/enable', { code: totpCode(secret) }), 200);
  expect(await c.post('/participants', { displayName: 'Child', birthDate: `${Number(today().slice(0, 4)) - 10}-01-01`, cycleId: cycle.id }), 200);
});
