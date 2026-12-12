// Admin-controlled mentor authorization and role-based sign-in. Numbers match the owner's required tests.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Account, AttendanceRequest, AuditLog, MentorAuthorization, PrayerRecord, Session, User } from '../src/models/index.js';
import { googleSignIn } from './fakeGoogle.js';
import { Client, entry, makeCycle, makeParticipant, makeUser, ORIGIN, startWorld, today } from './helpers.js';

const EMAIL = 'new@example.com';
let w; let admin; let mentor; let cycle; let child;
before(async () => { w = await startWorld(); });
after(() => w.stop());
beforeEach(async () => {
  await w.reset();
  admin = await makeUser(w.url, 'ADMIN');
  mentor = await makeUser(w.url, 'MENTOR');
  cycle = await makeCycle();
  child = await makeParticipant(w.url, mentor, cycle);
});

const expect = (res, status, code) => {
  assert.equal(res.status, status, JSON.stringify(res));
  if (code) assert.equal(res.code, code);
  return res;
};
const google = (email, options) => googleSignIn(w.url, ORIGIN, email, options);
const refused = async (email, code = 'ACCESS_ENDED', options = {}) => {
  const res = await google(email, options);
  assert.deepEqual([res.error, res.cookie], [code, undefined]);
};
/** Signs in with Google and returns a client that works. */
const enter = async (email, options) => {
  const { error, cookie } = await google(email, options);
  assert.equal(error, null);
  return new Client(w.url, cookie);
};
const authorize = async (email = EMAIL) => expect(await admin.api.post('/admin/mentors', { email, name: 'New' }), 200).data.id;
const act = (id, what, data) => admin.api.post(`/admin/mentors/${id}/${what}`, data);
const revoke = (id = mentor.user.id) => act(id, 'revoke', { reason: 'Left the program' });
const listed = async (email) => (await admin.api.get('/admin/mentors')).data.find((m) => m.email === email);
const attendance = () => `/enrollments/${child.enrollment.id}/attendance`;
const MENTOR_ROUTES = () => [
  ['GET', '/cycles'], ['GET', '/enrollments'], ['GET', '/requests'], ['GET', `/enrollments/${child.enrollment.id}/progress`],
  ['POST', attendance(), entry()], ['POST', '/participants', { displayName: 'X', birthDate: '2016-01-01', cycleId: cycle.id }],
  ['POST', `/requests/${cycle.id}/review`, { decision: 'ACCEPTED' }], ['PATCH', `/enrollments/${child.enrollment.id}/participant`, { displayName: 'X' }],
];

describe('required tests', () => {
  test('1. an unregistered email cannot sign in as Mentor', async () => {
    const before = await User.countDocuments();
    await refused('nobody@example.com', 'signup_disabled');
    assert.deepEqual([await User.countDocuments(), await Account.countDocuments({ providerId: 'google' })], [before, 0]);
  });

  test('2. a child cannot become a Mentor through Google', async () => {
    await refused(child.user.email, 'account_not_linked'); // their address is hidden, and never verified
  });

  test('3. Google must have verified the address', async () => {
    await authorize();
    await refused(EMAIL, 'account_not_linked', { email_verified: false });
  });

  test('4. a verified but unauthorized email cannot be used', async () => {
    await MentorAuthorization.deleteOne({ userId: mentor.user._id });
    await refused(mentor.user.email);
    expect(await mentor.api.get('/enrollments'), 401);
  });

  test('5. an authorized Mentor can sign in, with nothing else to set up', async () => {
    const c = await enter(mentor.user.email);
    assert.equal((await c.get('/me')).data.role, 'MENTOR');
    expect(await c.get('/enrollments'), 200);
  });

  test('6. a suspended Mentor is denied, and can be restored', async () => {
    expect(await act(mentor.user.id, 'suspend', { suspended: true }), 200);
    await refused(mentor.user.email);
    expect(await mentor.api.get('/enrollments'), 401);
    expect(await act(mentor.user.id, 'suspend', { suspended: true }), 409);
    expect(await act(mentor.user.id, 'suspend', { suspended: false }), 200);
    await enter(mentor.user.email);
    expect(await mentor.api.get('/enrollments'), 401); // the old session stays dead
  });

  test('7. a revoked Mentor is denied, and cannot simply be restored', async () => {
    expect(await act(mentor.user.id, 'revoke', {}), 400);
    expect(await revoke(), 200);
    await refused(mentor.user.email);
    expect(await act(mentor.user.id, 'suspend', { suspended: false }), 409);
    expect(await revoke(), 409);
  });

  test('8. each role enters by its own door, and gets its own permissions', async () => {
    await refused(admin.user.email, 'WRONG_PORTAL');
    await refused(mentor.user.email, 'WRONG_PORTAL', { portal: 'admin' });
    expect(await (await enter(admin.user.email, { portal: 'admin' })).get('/admin/audit'), 200);
    expect(await (await enter(mentor.user.email)).get('/admin/audit'), 403);
    const c = new Client(w.url);
    expect(await c.childSignIn(child.user.username), 200);
    expect(await c.get('/requests'), 403);
    expect(await c.get('/admin/audit'), 403);
    expect(await c.post('/participants', { displayName: 'X', birthDate: '2016-01-01', cycleId: cycle.id }), 403);
  });

  test('9. manipulating the role from the browser changes nothing', async () => {
    const c = new Client(w.url);
    expect(await c.post('/auth/sign-in/username', { username: child.user.username, password: 'correct horse battery', role: 'MENTOR' }), 200);
    expect(await c.post('/auth/update-user', { role: 'MENTOR' }), 404);
    expect(await c.patch('/me/language', { language: 'en', role: 'MENTOR' }), 400);
    expect(await c.call('GET', '/requests', undefined, { 'x-role': 'MENTOR' }), 403);
    expect(await admin.api.post('/admin/mentors', { email: EMAIL, name: 'X', role: 'ADMIN' }), 400);
    assert.equal((await User.findById(child.user._id)).role, 'PARTICIPANT');
    await enter(mentor.user.email, { role: 'ADMIN' });
    assert.equal((await User.findById(mentor.user._id)).role, 'MENTOR');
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
  test('shows who is allowed, and who has signed in yet', async () => {
    await authorize();
    assert.deepEqual([(await listed(EMAIL)).authorization, (await listed(EMAIL)).hasSignedIn], ['AUTHORIZED', false]);
    await enter(EMAIL);
    assert.equal((await listed(EMAIL)).hasSignedIn, true);
  });
  test('history lists each step with who and why', async () => {
    const id = await authorize();
    await act(id, 'suspend', { suspended: true });
    await act(id, 'suspend', { suspended: false });
    await revoke(id);
    const { data } = expect(await admin.api.get(`/admin/mentors/${id}/history`), 200);
    assert.deepEqual(data.map((a) => a.action), ['MENTOR_REVOKED', 'ACCOUNT_REINSTATED', 'ACCOUNT_SUSPENDED', 'MENTOR_WELCOMED', 'MENTOR_AUTHORIZED']);
    assert.deepEqual([data[0].reason, data[0].actorId.name], ['Left the program', admin.user.name]);
    assert.deepEqual(Object.keys(data[0].actorId).sort(), ['_id', 'name']);
  });
  test('only the Admin can use any of it', async () => {
    const id = mentor.user.id;
    for (const p of [mentor, child]) {
      for (const [method, path, data] of [['GET', ''], ['POST', '', { email: EMAIL, name: 'X' }], ['POST', `/${id}/revoke`, { reason: 'Testing' }], ['POST', `/${id}/suspend`, { suspended: false }], ['GET', `/${id}/history`]]) {
        expect(await p.api.call(method, `/admin/mentors${path}`, data), 403);
      }
    }
    expect(await revoke(child.user.id), 404);
    expect(await revoke(admin.user.id), 404);
  });
  test('it counts the children who need a new mentor, and they can be moved', async () => {
    const other = await makeUser(w.url, 'MENTOR');
    await revoke();
    assert.equal((await listed(mentor.user.email)).children, 1);
    const path = `/admin/enrollments/${child.enrollment.id}/mentor`;
    expect(await admin.api.patch(path, { mentorId: mentor.user.id }), 422, 'MENTOR_NOT_ACTIVE');
    expect(await admin.api.patch(path, { mentorId: other.user.id }), 200);
    expect(await other.api.post(attendance(), entry()), 200);
    assert.equal((await listed(mentor.user.email)).children, 0);
  });
});

describe('authorizing a revoked Mentor again', () => {
  test('needs a fresh sign-in, and keeps the same history', async () => {
    expect(await mentor.api.post(attendance(), entry()), 200);
    const { _id, token, expiresAt, createdAt } = await Session.findOne({ userId: mentor.user._id }).lean();
    await revoke();
    await refused(mentor.user.email);
    assert.equal(await authorize(mentor.user.email), mentor.user.id); // the same person
    await Session.create({ _id, userId: mentor.user._id, token, expiresAt, createdAt }); // a session that somehow survived
    expect(await mentor.api.get('/enrollments'), 401);
    const c = await enter(mentor.user.email);
    assert.deepEqual((await c.get('/enrollments')).data.map((e) => e._id), [child.enrollment.id]);
    assert.ok((await PrayerRecord.findOne()).verifiedBy.equals(mentor.user._id));
    assert.ok(await AuditLog.exists({ action: 'MENTOR_REAUTHORIZED', targetId: mentor.user.id }));
    assert.equal(await MentorAuthorization.countDocuments({ email: mentor.user.email }), 1);
  });
  test('an authorized or suspended Mentor, or an Admin, cannot be added again', async () => {
    expect(await admin.api.post('/admin/mentors', { email: mentor.user.email, name: 'X' }), 409);
    await act(mentor.user.id, 'suspend', { suspended: true });
    expect(await admin.api.post('/admin/mentors', { email: mentor.user.email.toUpperCase(), name: 'X' }), 409);
    expect(await admin.api.post('/admin/mentors', { email: admin.user.email, name: 'X' }), 409);
  });
});

test('an email that is already in use cannot be authorized', async () => {
  await authorize();
  expect(await admin.api.post('/admin/mentors', { email: EMAIL.toUpperCase(), name: 'Again' }), 409);
  assert.equal(await User.countDocuments({ email: EMAIL }), 1);
});

test('a refused Mentor sign-in is logged', async () => {
  await MentorAuthorization.updateOne({ userId: mentor.user._id }, { status: 'REVOKED' });
  await refused(mentor.user.email);
  assert.ok(await AuditLog.exists({ action: 'SIGN_IN_REFUSED', targetId: mentor.user.id, outcome: 'REFUSED' }));
  assert.equal(await Session.countDocuments({ userId: mentor.user._id }), 1); // only the earlier test session
});

test('the whole journey: authorized, signed in, working', async () => {
  await authorize();
  const c = await enter(EMAIL);
  expect(await c.post('/participants', { displayName: 'Child', birthDate: `${Number(today().slice(0, 4)) - 10}-01-01`, cycleId: cycle.id }), 200);
});
