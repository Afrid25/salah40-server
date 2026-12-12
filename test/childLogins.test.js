// The routes a mentor uses for a child's login. The rules behind them are tested in identity.test.js.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Account, AuditLog, ConsentRecord, Enrollment, MentorAuthorization, Participant, Session, User } from '../src/models/index.js';
import { Client, makeCycle, makeParticipant, makeUser, PASSWORD, startWorld } from './helpers.js';

const NEW_PASSWORD = 'another password';
const login = { username: 'Blue.Falcon', password: PASSWORD, consent: true };
let w; let admin; let mentor; let other; let sibling; let child;
before(async () => { w = await startWorld(); });
after(() => w.stop());
beforeEach(async () => {
  await w.reset();
  admin = await makeUser(w.url, 'ADMIN');
  mentor = await makeUser(w.url, 'MENTOR');
  other = await makeUser(w.url, 'MENTOR');
  const cycle = await makeCycle();
  sibling = await makeParticipant(w.url, mentor, cycle); // has a login already
  const participant = await Participant.create({ code: 'S40-NEW', publicCode: 'P-NEW', displayName: 'Rahim Uddin', birthDate: '2016-01-01' });
  child = { participant, enrollment: await Enrollment.create({ participantId: participant._id, cycleId: cycle._id, mentorId: mentor.user._id, enrolledOn: cycle.startDate }) };
});

const expect = (res, status, code) => {
  assert.equal(res.status, status, res.text);
  if (code) assert.equal(res.code, code);
  return res;
};
const at = (c = child) => `/enrollments/${c.enrollment.id}/login`;
const create = (data = {}, who = mentor) => who.api.post(at(), { ...login, ...data });
const reset = (password = NEW_PASSWORD, who = mentor) => who.api.post(`${at()}/password`, { password });
const signIn = (password = PASSWORD) => new Client(w.url).childSignIn('blue.falcon', password);
const nothingMade = async () => {
  const { userId, consentStatus } = await Participant.findById(child.participant._id);
  assert.deepEqual([userId, consentStatus, await ConsentRecord.countDocuments()], [undefined, 'NONE', 0]);
};

describe("creating a child's login", () => {
  test('the mentor creates it, sees the username, and the child signs in', async () => {
    assert.deepEqual(expect(await mentor.api.get(at()), 200).data, { username: null });
    assert.deepEqual(expect(await create(), 200).data, { username: 'blue.falcon' });
    assert.deepEqual((await mentor.api.get(at())).data, { username: 'blue.falcon' });
    const c = new Client(w.url);
    expect(await c.childSignIn('blue.falcon'), 200);
    assert.equal((await c.get('/me')).data.role, 'PARTICIPANT');
    assert.equal((await ConsentRecord.findOne()).method, 'MENTOR_CONFIRMED');
  });
  test('any active mentor, but not the Admin, a child or a visitor', async () => {
    for (const [who, status] of [[admin, 403], [sibling, 403], [{ api: new Client(w.url) }, 401]]) {
      expect(await who.api.get(at()), status);
      expect(await create({}, who), status);
      expect(await reset(NEW_PASSWORD, who), status);
    }
    await nothingMade();
    expect(await mentor.api.post('/enrollments/nonsense/login', login), 404);
    expect(await mentor.api.post('/enrollments/0123456789abcdef01234567/login', login), 404);
  });
  test('a mentor who did not add the child can see the login and reset it, and is audited', async () => {
    expect(await create(), 200);
    assert.deepEqual((await other.api.get(at())).data, { username: 'blue.falcon' });
    expect(await new Client(w.url).childSignIn('blue.falcon'), 200);
    const { userId } = await Participant.findById(child.participant._id);
    expect(await reset(NEW_PASSWORD, other), 200);
    assert.equal(await Session.countDocuments({ userId }), 0); // signed out
    expect(await signIn(NEW_PASSWORD), 200);
    assert.ok(await AuditLog.exists({ action: 'CHILD_PASSWORD_RESET', actorId: other.user._id, targetId: child.participant.id }));
  });
  test('a suspended mentor can do nothing', async () => {
    await MentorAuthorization.updateOne({ userId: other.user._id }, { status: 'SUSPENDED' });
    await User.updateOne({ _id: other.user._id }, { status: 'SUSPENDED' });
    expect(await create({}, other), 401);
    await nothingMade();
  });
  test('a revoked mentor can do nothing', async () => {
    await MentorAuthorization.updateOne({ userId: mentor.user._id }, { status: 'REVOKED' });
    expect(await create(), 401);
    expect(await reset(), 401);
    await nothingMade();
  });
  test("without the guardian's consent nothing is made", async () => {
    expect(await create({ consent: false }), 422, 'CONSENT_REQUIRED');
    expect(await create({ consent: undefined }), 422, 'CONSENT_REQUIRED');
    for (const consent of ['true', 1, null]) expect(await create({ consent }), 400, 'INVALID_INPUT');
    await nothingMade();
  });
  test('consent the Admin withdrew stays withdrawn', async () => {
    await Participant.updateOne({ _id: child.participant._id }, { consentStatus: 'WITHDRAWN' });
    expect(await create(), 422, 'CONSENT_WITHDRAWN');
    assert.equal(await User.countDocuments({ username: 'blue.falcon' }), 0);
  });
  test('a taken username, the real name and a second login are refused', async () => {
    expect(await create({ username: sibling.user.username }), 409, 'USERNAME_TAKEN');
    expect(await create({ username: 'rahim.uddin' }), 422, 'USERNAME_IS_REAL_NAME');
    await nothingMade();
    expect(await create(), 200);
    expect(await create({ username: 'again' }), 409, 'ALREADY_EXISTS');
  });
  test('bad input, and anything extra such as a role, is refused', async () => {
    for (const username of ['ab', 'a b c', 'রহিম', 'x'.repeat(31), '', null, { $ne: null }]) expect(await create({ username }), 400, 'INVALID_INPUT');
    for (const password of ['short12', 'x'.repeat(129), '', null, { $ne: null }]) expect(await create({ password }), 400, 'INVALID_INPUT');
    for (const extra of [{ role: 'ADMIN' }, { status: 'ACTIVE' }, { participantId: sibling.participant.id }, { email: 'x@example.com' }]) expect(await create(extra), 400, 'INVALID_INPUT');
    await nothingMade();
  });
  test('a change from another site is refused', async () => {
    const headers = { origin: 'https://evil.example' };
    expect(await mentor.api.call('POST', at(), login, headers), 403, 'ORIGIN');
    expect(await mentor.api.call('POST', `${at()}/password`, { password: NEW_PASSWORD }, headers), 403, 'ORIGIN');
    await nothingMade();
  });
});

describe("resetting a child's password", () => {
  test('the old password and every session end', async () => {
    await create();
    const c = new Client(w.url);
    expect(await c.childSignIn('blue.falcon'), 200);
    assert.equal(expect(await reset(), 200).data, null);
    expect(await c.get('/cycles'), 401);
    expect(await signIn(), 401);
    expect(await signIn(NEW_PASSWORD), 200);
  });
  test('a short password changes nothing', async () => {
    await create();
    for (const password of ['short12', 'x'.repeat(129), undefined, { $ne: null }]) expect(await mentor.api.post(`${at()}/password`, { password }), 400, 'INVALID_INPUT');
    expect(await signIn(), 200);
  });
  test('a child without a login has nothing to reset', async () => {
    expect(await reset(), 409, 'NO_LOGIN');
  });
});

test('no answer or audit entry holds a password or its hash', async () => {
  const replies = [await create(), await mentor.api.get(at()), await reset(), await create({ username: 'again' }), await create({ password: 'short12' }), await mentor.api.get(`/enrollments/${child.enrollment.id}/progress`), await mentor.api.get('/enrollments')];
  const { password: hash } = await Account.findOne({ userId: (await User.findOne({ username: 'blue.falcon' }))._id });
  const seen = replies.map((r) => r.text).join() + JSON.stringify(await AuditLog.find().lean());
  for (const secret of [PASSWORD, NEW_PASSWORD, 'short12', hash, '$argon2']) assert.ok(!seen.includes(secret));
});
