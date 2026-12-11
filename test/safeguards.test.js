// Ranking precedence, consent, children's privacy and account recovery.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { AttendanceRequest, AuditLog, ConsentRecord, Cycle, Enrollment, OneTimeCode, Participant, PrayerRecord, Session, User } from '../src/models/index.js';
import { PRAYERS } from '../src/domain/rules.js';
import { addDays, cycleEnd } from '../src/domain/dates.js';
import { finalize } from '../src/services/results.js';
import { issueMfaRecovery } from '../src/services/auth.js';
import { encrypt, sha256 } from '../src/crypto.js';
import { adminRoutes } from '../src/routes/admin.js';
import { campaignRoutes } from '../src/routes/campaign.js';
import { Client, entry, makeCycle, makeParticipant, makeUser, PASSWORD, qazaEntry, signIn, startWorld, today, totpCode } from './helpers.js';

const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const NEW_PASSWORD = 'a brand new password';
let w; let admin; let mentor; let other; let cycle; let child;
before(async () => { w = await startWorld(); });
after(() => w.stop());
beforeEach(async () => {
  await w.reset();
  const staff = { totpEnabled: true, totpSecret: encrypt(SECRET, w.config.ENCRYPTION_KEY) };
  admin = await makeUser(w.url, 'ADMIN', staff);
  mentor = await makeUser(w.url, 'MENTOR', { ...staff, recoveryHashes: [sha256('SPARECODE123')] });
  other = await makeUser(w.url, 'MENTOR', staff);
  cycle = await makeCycle();
  child = await makeParticipant(w.url, mentor, cycle);
});

const at = (c = child) => `/enrollments/${c.enrollment.id}`;
const expect = (res, status, code) => {
  assert.equal(res.status, status, JSON.stringify(res));
  if (code) assert.equal(res.code, code);
  return res;
};
const GRANT = { status: 'GRANTED', method: 'PAPER_FORM', consentDate: today(), verified: true };
const WITHDRAW = { status: 'WITHDRAWN', reason: 'Parent asked' };
const consent = (data, c = child) => admin.api.post(`/admin/participants/${c.participant.id}/consent`, data);
const save = (c, slots) => PrayerRecord.insertMany(slots.map(([date, prayer]) => ({
  enrollmentId: c.enrollment._id, date, prayer, kind: 'ON_TIME', location: 'MOSQUE', congregation: true, verification: 'VERIFIED',
  source: 'MENTOR', submittedBy: mentor.user._id, verifiedBy: mentor.user._id, submittedOn: date, late: false,
})));
const days = (n, prayers) => Array.from({ length: n }, (_, i) => prayers.map((p) => [addDays(cycle.startDate, i), p])).flat();
const ended = async (daysAgo = 60) => {
  const startDate = addDays(today(), -daysAgo);
  cycle = await Cycle.findByIdAndUpdate(cycle._id, { startDate, endDate: cycleEnd(startDate), awards: [{ rank: 1, title: 'Prize' }] }, { returnDocument: 'after' });
  await Enrollment.updateMany({}, { enrolledOn: startDate });
};
const ranking = async () => (await admin.api.get(`/admin/cycles/${cycle.id}/ranking`)).data;
const waitFor = async (check) => {
  for (let i = 0; i < 100; i += 1) { const found = await check(); if (found) return found; await new Promise((r) => { setTimeout(r, 20); }); }
  return assert.fail('Nothing happened in time');
};

describe('ranking precedence, from saved attendance', () => {
  test('101 prayers beat 100, even against twenty full days and more Fajr and Isha', async () => {
    const rival = await makeParticipant(w.url, mentor, cycle);
    await ended();
    await save(child, days(34, ['DHUHR', 'ASR', 'MAGHRIB']).slice(0, 101));
    await save(rival, days(20, PRAYERS));
    const list = await ranking();
    assert.deepEqual(list.map((r) => [r.code, r.rank, r.onTimeMosqueCount, r.fiveMosqueDays, r.fajrIshaMosqueCount]), [
      [child.participant.code, 1, 101, 0, 0], [rival.participant.code, 2, 100, 20, 40],
    ]);
    await admin.api.post(`/admin/cycles/${cycle.id}/finalize`);
    assert.deepEqual((await ranking()).map((r) => r.code), list.map((r) => r.code)); // and in the final results
  });
  test('equal prayers: more full days wins', async () => {
    const rival = await makeParticipant(w.url, mentor, cycle);
    await ended();
    await save(child, days(2, PRAYERS));
    await save(rival, days(10, ['FAJR']));
    assert.deepEqual((await ranking()).map((r) => r.code), [child.participant.code, rival.participant.code]);
  });
  test('equal prayers and days: more Fajr and Isha wins; all equal shares a rank', async () => {
    const [b, c] = [await makeParticipant(w.url, mentor, cycle), await makeParticipant(w.url, mentor, cycle)];
    await ended();
    await save(child, days(3, ['ASR']));
    await save(b, days(3, ['FAJR']));
    await save(c, days(3, ['ISHA']));
    const list = await ranking();
    assert.deepEqual(list.map((r) => r.rank), [1, 1, 2]);
    assert.equal(list[2].code, child.participant.code);
  });
  test('extra home, Qaza, lone, pending and voided prayers change nothing', async () => {
    const rival = await makeParticipant(w.url, mentor, cycle);
    await save(child, [[today(), 'FAJR'], [today(), 'DHUHR']]);
    await save(rival, [[today(), 'FAJR']]);
    const date = addDays(today(), -1);
    const post = (who, data) => who.api.post(`${at(rival)}/attendance`, data);
    for (const data of [entry({ date, location: 'HOME', congregation: false }), qazaEntry({ date, prayer: 'ASR' }), entry({ date, prayer: 'ISHA', congregation: false })]) {
      expect(await post(mentor, data), 200);
    }
    expect(await post(rival, entry({ prayer: 'ASR' })), 200);
    await save(rival, [[today(), 'ISHA']]);
    await PrayerRecord.updateOne({ enrollmentId: rival.enrollment._id, date: today(), prayer: 'ISHA' }, { verification: 'VOIDED' });
    assert.deepEqual((await ranking()).map((r) => [r.rank, r.onTimeMosqueCount]), [[1, 2], [2, 1]]);
  });
});

describe('Qaza deadline', () => {
  test('results cannot be final until the last day\'s Qaza deadline passes', async () => {
    const at12 = (date) => new Date(`${date}T06:00:00Z`);
    await assert.rejects(finalize(admin.user, cycle, w.config, at12(addDays(cycle.endDate, 1))), /CYCLE_NOT_ENDED/);
    await finalize(admin.user, cycle, w.config, at12(addDays(cycle.endDate, 2)));
    assert.ok((await Cycle.findById(cycle.id)).finalizedAt);
  });
  test('one unfinished Qaza breaks the streak, even when the others were done', async () => {
    const [two, one] = [addDays(today(), -2), addDays(today(), -1)];
    await save(child, [...PRAYERS.map((p) => [addDays(today(), -3), p]), ...['DHUHR', 'MAGHRIB', 'ISHA'].map((p) => [two, p])]);
    await Enrollment.updateOne({ _id: child.enrollment._id }, { enrolledOn: addDays(today(), -3) });
    for (const prayer of ['FAJR', 'ASR']) expect(await mentor.api.post(`${at()}/attendance`, qazaEntry({ date: two, prayer })), 200);
    const [first] = (await mentor.api.get(`${at()}/qaza`)).data;
    expect(await mentor.api.post(`${at()}/qaza/${first._id}/complete`, { completedOn: one }), 200);
    assert.equal((await child.api.get(`${at()}/progress`)).data.streak.days, 0);
  });
});

describe('consent', () => {
  const born = () => `${Number(cycle.startDate.slice(0, 4)) - 10}-01-01`;
  const register = async () => (await mentor.api.post('/participants', { displayName: 'New Child', birthDate: born(), cycleId: cycle.id })).data;

  test('a new child cannot take part in anything until consent is recorded', async () => {
    const { id, enrollmentId } = await register();
    const path = `/enrollments/${enrollmentId}/attendance`;
    expect(await mentor.api.post(path, entry()), 422, 'CONSENT_REQUIRED');
    expect(await admin.api.post(`/admin/participants/${id}/code`), 422, 'CONSENT_REQUIRED');
    const next = await makeCycle(-3);
    expect(await admin.api.post('/admin/enrollments', { participantId: id, cycleId: next.id, mentorId: mentor.user.id }), 422, 'CONSENT_REQUIRED');
    assert.equal(await PrayerRecord.countDocuments() + await AttendanceRequest.countDocuments(), 0);
    expect(await admin.api.post(`/admin/participants/${id}/consent`, GRANT), 200);
    expect(await mentor.api.post(path, entry()), 200);
    expect(await admin.api.post(`/admin/participants/${id}/code`), 200);
  });
  test('only an Admin can record it; mentors and children cannot', async () => {
    const { id } = await register();
    for (const p of [mentor, child]) {
      expect(await p.api.post(`/admin/participants/${id}/consent`, GRANT), 403);
      expect(await p.api.get(`/admin/participants/${id}/consent`), 403);
    }
    expect(await new Client(w.url).post(`/admin/participants/${id}/consent`, GRANT), 401);
    assert.equal((await Participant.findById(id)).consentStatus, 'NONE');
  });
  test('it must be checked, dated, and free of guardian details', async () => {
    const { id } = await register();
    const path = `/admin/participants/${id}/consent`;
    for (const bad of [{ ...GRANT, verified: false }, { ...GRANT, consentDate: undefined }, { ...GRANT, method: 'PHONE' }, { ...GRANT, guardianName: 'X' }]) expect(await admin.api.post(path, bad), 400);
    expect(await admin.api.post(path, { ...GRANT, consentDate: addDays(today(), 1) }), 422, 'DATE_NOT_ALLOWED');
    expect(await admin.api.post(path, WITHDRAW), 409, 'CONSENT_UNCHANGED');
    expect(await admin.api.post(path, GRANT), 200);
    expect(await admin.api.post(path, GRANT), 409, 'CONSENT_UNCHANGED');
  });
  test('withdrawal stops everything at once, keeps the history and can be reversed', async () => {
    await save(child, [[today(), 'FAJR']]);
    expect(await child.api.post(`${at()}/attendance`, entry({ prayer: 'ASR' })), 200);
    expect(await consent({ status: 'WITHDRAWN' }), 400); // a reason is required
    expect(await consent(WITHDRAW), 200);
    expect(await child.api.get('/cycles'), 401);
    expect(await new Client(w.url).post('/legacy-auth/login', { accountType: 'USER', loginId: child.user.loginId, password: PASSWORD }), 401);
    expect(await mentor.api.post(`${at()}/attendance`, entry({ prayer: 'ISHA' })), 422, 'CONSENT_REQUIRED');
    const [pending] = (await mentor.api.get('/requests')).data;
    expect(await mentor.api.post(`/requests/${pending._id}/review`, { decision: 'ACCEPTED' }), 422, 'CONSENT_REQUIRED');
    expect(await mentor.api.post(`/requests/${pending._id}/review`, { decision: 'REJECTED', reason: 'Withdrawn' }), 200);
    assert.equal(await PrayerRecord.countDocuments(), 1);
    expect(await consent(GRANT), 200);
    expect(await signIn(w.url, child.user).then((c) => c.get('/cycles')), 200);
    const history = (await admin.api.get(`/admin/participants/${child.participant.id}/consent`)).data;
    assert.deepEqual(history.map((h) => [h.status, h.recordedBy]), [['WITHDRAWN', admin.user.id], ['GRANTED', admin.user.id]]);
    assert.equal(await AuditLog.countDocuments({ action: /^CONSENT_/, actorId: admin.user._id }), 2);
  });
  test('an unused activation code dies with consent', async () => {
    const { id, code: participantCode } = await register();
    await admin.api.post(`/admin/participants/${id}/consent`, GRANT);
    const { code } = (await admin.api.post(`/admin/participants/${id}/code`)).data;
    await admin.api.post(`/admin/participants/${id}/consent`, WITHDRAW);
    expect(await new Client(w.url).post('/legacy-auth/activate', { participantCode, code, password: PASSWORD }), 401);
  });
  test('restoring a deleted child does not bring back a login without consent', async () => {
    const { id } = (await admin.api.post(`/admin/participants/${child.participant.id}/deletion`)).data;
    await admin.api.post(`/admin/deletions/${id}/acknowledge`);
    await admin.api.post(`/admin/deletions/${id}/execute`, { phrase: 'DELETE', reason: 'Asked' });
    expect(await consent(WITHDRAW), 200);
    expect(await consent(GRANT), 409); // not while deleted
    expect(await admin.api.post(`/admin/participants/${child.participant.id}/restore`, { reason: 'Mistake' }), 200);
    assert.equal((await User.findById(child.user._id)).status, 'SUSPENDED');
  });
  test('entries racing a withdrawal are saved before it or refused', async () => {
    const results = await Promise.all([...PRAYERS.map((prayer) => mentor.api.post(`${at()}/attendance`, entry({ prayer }))), consent(WITHDRAW)]);
    expect(results.at(-1), 200);
    const saved = results.slice(0, -1).filter((r) => r.status === 200).length;
    assert.equal(await PrayerRecord.countDocuments(), saved);
    expect(await mentor.api.post(`${at()}/attendance`, entry({ date: addDays(today(), -1) })), 422, 'CONSENT_REQUIRED');
  });
  test('consent never unlocks registration while it is switched off', async () => {
    const c = new Client(await w.with({ MINOR_REGISTRATION_ENABLED: false }), admin.api.token, admin.api.csrf);
    expect(await c.post('/participants', { displayName: 'A', birthDate: born(), cycleId: cycle.id, mentorId: mentor.user.id }), 422, 'MINOR_REGISTRATION_DISABLED');
  });
});

describe("children's privacy", () => {
  const top = async (person) => expect(await person.api.get(`/cycles/${cycle.id}/top`), 200).data;
  const nickname = (publicName, c = child) => admin.api.put(`/admin/participants/${c.participant.id}/public-name`, { publicName });

  test('others see a neutral code, never a real name, login code or figure', async () => {
    const friend = await makeParticipant(w.url, mentor, cycle);
    await save(child, [[today(), 'FAJR']]);
    const seen = await friend.api.get(`/cycles/${cycle.id}/top`);
    assert.deepEqual(seen.data, [{ rank: 1, label: child.participant.publicCode, mine: false }]);
    for (const secret of [child.participant.displayName, child.participant.code, child.participant.id]) assert.ok(!seen.text.includes(secret));
    assert.equal((await top(child))[0].mine, true);
  });
  test('an approved nickname is shown; only an Admin sets it, and it cannot be the real name', async () => {
    await save(child, [[today(), 'FAJR']]);
    for (const p of [mentor, child]) expect(await p.api.put(`/admin/participants/${child.participant.id}/public-name`, { publicName: 'X' }), 403);
    expect(await nickname(child.participant.displayName.toUpperCase()), 422, 'PUBLIC_NAME_IS_REAL_NAME');
    expect(await nickname('Falcon'), 200);
    assert.equal((await top(child))[0].label, 'Falcon');
    assert.doesNotMatch(JSON.stringify(await AuditLog.find().lean()), /Falcon/);
    expect(await nickname(null), 200);
    assert.equal((await top(child))[0].label, child.participant.publicCode);
  });
  test('withdrawn consent hides a child at once, without moving anyone else', async () => {
    const friend = await makeParticipant(w.url, mentor, cycle);
    await save(child, [[today(), 'FAJR'], [today(), 'ASR']]);
    await save(friend, [[today(), 'FAJR']]);
    await nickname('Falcon');
    assert.equal((await top(friend)).length, 2);
    await consent(WITHDRAW);
    assert.deepEqual((await top(friend)).map((t) => [t.rank, t.mine]), [[2, true]]);
    expect(await nickname('Falcon'), 422, 'CONSENT_REQUIRED');
  });
  test('the shareable file has no names or figures; the private one does, and both are logged', async () => {
    await ended();
    await save(child, [[cycle.startDate, 'FAJR']]);
    expect(await admin.api.post(`/admin/cycles/${cycle.id}/finalize`), 200);
    const path = `/admin/cycles/${cycle.id}/results.csv`;
    const shared = expect(await admin.api.get(path), 200).text;
    assert.deepEqual(shared.replace('﻿', '').trim().split('\r\n'), ['"Rank","Participant","Award"', `"1","${child.participant.publicCode}","Prize"`]);
    const named = expect(await admin.api.get(`${path}?names=true`), 200).text;
    assert.ok(named.includes(child.participant.displayName));
    assert.deepEqual((await AuditLog.find({ action: 'RESULTS_EXPORTED' })).map((a) => a.details.withNames), [false, true]);
    for (const p of [mentor, child]) expect(await p.api.get(path), 403);
    await consent(WITHDRAW);
    assert.ok(!(await admin.api.get(path)).text.includes(child.participant.publicCode));
  });
  test('birth dates never leave the server', async () => {
    const { birthDate } = child.participant;
    for (const p of [admin, mentor, child]) {
      for (const path of ['/enrollments', `${at()}/progress`]) assert.ok(!(await p.api.get(path)).text.includes(birthDate));
    }
  });
  test('a mentor may correct the name of an assigned child only', async () => {
    expect(await other.api.patch(`${at()}/participant`, { displayName: 'Hacked' }), 404);
    expect(await child.api.patch(`${at()}/participant`, { displayName: 'Hacked' }), 403);
    expect(await mentor.api.patch(`${at()}/participant`, { displayName: 'Fixed', birthDate: '2000-01-01' }), 400);
    expect(await mentor.api.patch(`${at()}/participant`, { displayName: 'Fixed' }), 200);
    assert.equal((await child.api.get('/me')).data.name, 'Fixed');
  });
  test('a reassigned mentor loses access at once', async () => {
    expect(await admin.api.patch(`/admin/enrollments/${child.enrollment.id}/mentor`, { mentorId: other.user.id }), 200);
    for (const path of ['progress', 'qaza', `attendance?from=${today()}&to=${today()}`]) expect(await mentor.api.get(`${at()}/${path}`), 404);
    expect(await mentor.api.post(`${at()}/attendance`, entry()), 404);
  });

  const routesOf = (router, prefix) => router.stack.filter((l) => l.route).flatMap((l) => Object.keys(l.route.methods)
    .map((m) => [m.toUpperCase(), prefix + l.route.path.replace(/:\w+/g, '0'.repeat(24))]));
  test('every campaign and Admin route refuses strangers', async () => {
    const routes = [...routesOf(adminRoutes(w.config, {}), '/admin'), ...routesOf(campaignRoutes(w.config), '')];
    assert.ok(routes.length > 40, `${routes.length}`);
    for (const [method, path] of routes) assert.equal((await new Client(w.url).call(method, path, method === 'GET' ? undefined : {})).status, 401, `${method} ${path}`);
  });
  test('every Admin route refuses mentors and children', async () => {
    for (const [method, path] of routesOf(adminRoutes(w.config, {}), '/admin')) {
      for (const p of [mentor, child]) assert.equal((await p.api.call(method, path, method === 'GET' ? undefined : {})).status, 403, `${method} ${path}`);
    }
  });
});

describe('password recovery for staff', () => {
  const forgot = (email) => new Client(w.url).post('/legacy-auth/password/forgot', { email });
  const reset = (token, password = NEW_PASSWORD) => new Client(w.url).post('/legacy-auth/password/reset', { token, password });
  const tokenFor = async (person) => {
    expect(await forgot(person.user.loginId), 200);
    return (await waitFor(() => w.mail.find((m) => m.to === person.user.loginId && m.text.includes('/reset-password#')))).text.match(/#(\S+)/)[1];
  };
  test('a new password works, old sessions end, and the second factor is still required', async () => {
    const token = await tokenFor(mentor);
    expect(await reset(token), 200);
    expect(await mentor.api.get('/cycles'), 401);
    expect(await new Client(w.url).post('/legacy-auth/login', { accountType: 'MENTOR', loginId: mentor.user.loginId, password: PASSWORD }), 401);
    const c = new Client(w.url);
    assert.equal(expect(await c.post('/legacy-auth/login', { accountType: 'MENTOR', loginId: mentor.user.loginId, password: NEW_PASSWORD }), 200).data.mfa, 'VERIFY');
    expect(await c.get('/enrollments'), 403, 'MFA_REQUIRED');
    expect(await c.post('/legacy-auth/mfa/setup'), 403);
    expect(await reset(token), 401, 'INVALID_CODE');
    await waitFor(() => w.mail.some((m) => m.text.includes('was changed')));
    assert.deepEqual((await AuditLog.find({ action: /^PASSWORD_/ }).sort({ createdAt: 1 })).map((a) => a.action), ['PASSWORD_RESET_REQUESTED', 'PASSWORD_RESET']);
  });
  test('nothing reveals who has an account, and children and suspended staff get no link', async () => {
    await User.updateOne({ _id: other.user._id }, { status: 'SUSPENDED' });
    await User.updateOne({ _id: child.user._id }, { loginId: 'kid@example.com' });
    const replies = [];
    for (const email of ['nobody@example.com', 'kid@example.com', other.user.loginId, mentor.user.loginId]) replies.push((await forgot(email)).text);
    assert.equal(new Set(replies).size, 1);
    await waitFor(() => w.mail.length > 0);
    assert.deepEqual(w.mail.map((m) => m.to), [mentor.user.loginId]);
  });
  test('expired, suspended and weak attempts fail; repeats send one email', async () => {
    const token = await tokenFor(mentor);
    await forgot(mentor.user.loginId);
    expect(await reset(token, 'short'), 400);
    await User.updateOne({ _id: mentor.user._id }, { status: 'SUSPENDED' });
    expect(await reset(token), 401);
    await User.updateOne({ _id: mentor.user._id }, { status: 'ACTIVE' });
    await OneTimeCode.updateMany({}, { expiresAt: new Date(0) });
    expect(await reset(token), 401);
    assert.equal(w.mail.length, 1);
  });
  test('it does not lift a lock, and only a hash of the link is kept', async () => {
    const lockedUntil = new Date(Date.now() + 600_000);
    await User.updateOne({ _id: mentor.user._id }, { lockedUntil });
    const token = await tokenFor(mentor);
    assert.ok(!JSON.stringify(await OneTimeCode.find().lean()).includes(token));
    expect(await reset(token), 200);
    assert.deepEqual((await User.findById(mentor.user._id)).lockedUntil, lockedUntil);
  });
  test('one kind of link cannot be used as another', async () => {
    const token = await tokenFor(mentor);
    expect(await new Client(w.url).post('/legacy-auth/accept-invite', { token, password: NEW_PASSWORD }), 401);
    expect(await new Client(w.url).post('/legacy-auth/mfa/recover', { token, password: PASSWORD }), 401);
  });
});

describe('authenticator recovery', () => {
  const approve = (data = {}, who = admin) => who.api.post(`/admin/mentors/${mentor.user.id}/mfa-recovery`, { code: totpCode(SECRET), reason: 'Lost phone, met in person', identityChecked: true, ...data });
  const recover = (token, password = PASSWORD) => new Client(w.url).post('/legacy-auth/mfa/recover', { token, password });
  const link = async () => { expect(await approve(), 200); return w.mail.at(-1).text.match(/\/recover#(\S+)/)[1]; };
  const begin = async (token) => { const c = new Client(w.url); assert.equal(expect(await c.post('/legacy-auth/mfa/recover', { token, password: PASSWORD }), 200).data.mfa, 'SETUP'); return c; };
  const finish = async (c) => {
    const { secret } = expect(await c.post('/legacy-auth/mfa/setup'), 200).data;
    return { secret, ...expect(await c.post('/legacy-auth/mfa/enable', { code: totpCode(secret) }), 200).data };
  };
  const verify = async (code) => (await signIn(w.url, mentor.user, false)).post('/legacy-auth/mfa/verify', { code });
  // Earlier codes are refused once used, so look one step ahead.
  const nextCode = (secret) => totpCode(secret, Date.now() + 30_000);

  test('Admin approval, the emailed link and the password together allow a new authenticator', async () => {
    const token = await link();
    assert.equal(w.mail.at(-1).to, mentor.user.loginId);
    const c = await begin(token);
    expect(await c.get('/enrollments'), 403, 'MFA_REQUIRED');
    expect(await mentor.api.get('/enrollments'), 401);
    const { secret, recoveryCodes } = await finish(c);
    expect(await c.get('/enrollments'), 200);
    expect(await verify(nextCode(SECRET)), 401);
    expect(await verify('SPARECODE123'), 401);
    expect(await verify(nextCode(secret)), 200);
    expect(await verify(recoveryCodes[0]), 200);
    expect(await recover(token), 401);
    const actions = (await AuditLog.find({ action: /^MFA_/ }).sort({ createdAt: 1 })).map((a) => a.action);
    assert.deepEqual(actions, ['MFA_RECOVERY_APPROVED', 'MFA_RECOVERY_STARTED', 'MFA_REPLACED']);
    await waitFor(() => w.mail.some((m) => m.text.includes('was replaced')));
  });
  test('until it is finished, the old authenticator still protects the account', async () => {
    await begin(await link());
    const thief = await signIn(w.url, mentor.user, false);
    assert.equal((await thief.get('/me')).data.mfa, 'VERIFY');
    expect(await thief.post('/legacy-auth/mfa/setup'), 403);
    expect(await verify(nextCode(SECRET)), 200);
  });
  test('the link alone, with a wrong password, gets nowhere', async () => {
    const token = await link();
    for (let i = 0; i < 5; i += 1) expect(await recover(token, 'wrong'), 401);
    expect(await recover(token), 401, 'SIGN_IN_FAILED'); // now locked
    assert.equal(await Session.countDocuments({ userId: mentor.user._id, recovering: true }), 0);
  });
  test('approval needs an Admin, a fresh code, a reason and checked identity', async () => {
    for (const p of [mentor, other, child]) expect(await approve({}, p), 403);
    expect(await approve({ code: '000000' }), 401, 'INVALID_CODE');
    for (const bad of [{ reason: '' }, { identityChecked: false }, { code: undefined }]) expect(await approve(bad), 400);
    assert.equal(w.mail.length, 0);
    expect(await approve(), 200);
    expect(await approve(), 401, 'INVALID_CODE'); // the same code again
  });
  test('the link cannot change a password or accept an invitation', async () => {
    const token = await link();
    for (const path of ['/legacy-auth/password/reset', '/legacy-auth/accept-invite']) expect(await new Client(w.url).post(path, { token, password: NEW_PASSWORD }), 401, 'INVALID_CODE');
  });
  test('it works for active mentors only', async () => {
    const second = await makeUser(w.url, 'ADMIN', { totpEnabled: true });
    const path = (u) => `/admin/mentors/${u.id}/mfa-recovery`;
    const data = { code: totpCode(SECRET), reason: 'Lost phone', identityChecked: true };
    expect(await admin.api.post(path(second.user), data), 404);
    const token = await link();
    await admin.api.post(`/admin/mentors/${mentor.user.id}/suspend`, { suspended: true });
    expect(await recover(token), 401);
  });
  test('an unfinished recovery session expires', async () => {
    const c = await begin(await link());
    const session = await Session.findOne({ recovering: true });
    assert.ok(session.expiresAt - Date.now() <= 30 * 60_000);
    await Session.updateOne({ _id: session._id }, { expiresAt: new Date(0) });
    expect(await c.post('/legacy-auth/mfa/setup'), 401);
  });
  test('an owner can change phones with their password and a code', async () => {
    const extra = await signIn(w.url, mentor.user);
    const replace = (data) => mentor.api.post('/legacy-auth/mfa/replace', data);
    expect(await replace({ password: 'wrong', code: 'SPARECODE123' }), 401, 'SIGN_IN_FAILED');
    expect(await replace({ password: PASSWORD, code: '000000' }), 401, 'INVALID_CODE');
    expect(await replace({ password: PASSWORD, code: 'SPARECODE123' }), 200);
    expect(await mentor.api.get('/enrollments'), 403, 'MFA_REQUIRED');
    const { secret } = await finish(mentor.api);
    expect(await mentor.api.get('/enrollments'), 200);
    expect(await extra.get('/enrollments'), 401);
    expect(await verify(nextCode(secret)), 200);
  });
  test('a session without its second factor cannot replace it', async () => {
    const half = await signIn(w.url, mentor.user, false);
    expect(await half.post('/legacy-auth/mfa/replace', { password: PASSWORD, code: 'SPARECODE123' }), 403, 'MFA_REQUIRED');
  });
  test('an Admin recovers with a link made on the server', async () => {
    const token = await issueMfaRecovery(null, admin.user, 'Issued on the server');
    const c = await begin(token);
    await finish(c);
    expect(await c.get('/admin/audit'), 200);
    assert.equal((await AuditLog.findOne({ action: 'MFA_RECOVERY_APPROVED' })).actorRole, 'SYSTEM');
  });
});

test('consent history and withdrawal survive in the database unchanged', async () => {
  await consent(WITHDRAW);
  await consent(GRANT);
  const [first, second] = await ConsentRecord.find().sort({ createdAt: 1 }).lean();
  assert.deepEqual([first.reason, second.method, second.consentDate], ['Parent asked', 'PAPER_FORM', today()]);
});
