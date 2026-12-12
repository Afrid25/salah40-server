// Ranking precedence, consent and children's privacy.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { AttendanceRequest, AuditLog, ConsentRecord, Cycle, Enrollment, MentorAuthorization, Participant, PrayerRecord, Session, User } from '../src/models/index.js';
import { PRAYERS } from '../src/domain/rules.js';
import { addDays, cycleEnd } from '../src/domain/dates.js';
import { finalize } from '../src/services/results.js';
import { adminRoutes } from '../src/routes/admin.js';
import { campaignRoutes } from '../src/routes/campaign.js';
import { Client, entry, makeCycle, makeParticipant, makeUser, qazaEntry, signIn, startWorld, today } from './helpers.js';

let w; let admin; let mentor; let other; let cycle; let child;
before(async () => { w = await startWorld(); });
after(() => w.stop());
beforeEach(async () => {
  await w.reset();
  admin = await makeUser(w.url, 'ADMIN');
  mentor = await makeUser(w.url, 'MENTOR');
  other = await makeUser(w.url, 'MENTOR');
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
    const next = await makeCycle(-3);
    expect(await admin.api.post('/admin/enrollments', { participantId: id, cycleId: next.id, mentorId: mentor.user.id }), 422, 'CONSENT_REQUIRED');
    assert.equal(await PrayerRecord.countDocuments() + await AttendanceRequest.countDocuments(), 0);
    expect(await admin.api.post(`/admin/participants/${id}/consent`, GRANT), 200);
    expect(await mentor.api.post(path, entry()), 200);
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
    for (const bad of [{ ...GRANT, verified: false }, { ...GRANT, consentDate: undefined }, { ...GRANT, method: 'PHONE' }, { ...GRANT, method: 'MENTOR_CONFIRMED' }, { ...GRANT, guardianName: 'X' }]) expect(await admin.api.post(path, bad), 400);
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
    expect(await new Client(w.url).childSignIn(child.user.username), 403, 'ACCESS_ENDED');
    assert.equal(await Session.countDocuments({ userId: child.user._id }), 0);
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
    const c = new Client(await w.with({ MINOR_REGISTRATION_ENABLED: false }), admin.api.cookie);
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
    assert.deepEqual((await AuditLog.find({ action: 'RESULTS_EXPORTED' }).sort({ createdAt: 1 })).map((a) => a.details.withNames), [false, true]);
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
  test('any mentor may correct a name; a child may not', async () => {
    expect(await child.api.patch(`${at()}/participant`, { displayName: 'Hacked' }), 403);
    expect(await other.api.patch(`${at()}/participant`, { displayName: 'Other' }), 200);
    assert.ok(await AuditLog.exists({ action: 'PARTICIPANT_RENAMED', actorId: other.user._id }));
    expect(await mentor.api.patch(`${at()}/participant`, { displayName: 'Fixed', birthDate: '2000-01-01' }), 400);
    expect(await mentor.api.patch(`${at()}/participant`, { displayName: 'Fixed' }), 200);
    assert.equal((await child.api.get('/me')).data.name, 'Fixed');
  });
  test('a suspended, revoked or never authorized mentor is refused at once', async () => {
    const paths = ['progress', 'qaza', `attendance?from=${today()}&to=${today()}`];
    const refused = async (who) => {
      for (const path of paths) expect(await who.api.get(`${at()}/${path}`), 401);
      expect(await who.api.post(`${at()}/attendance`, entry()), 401);
      expect(await who.api.get(`/roster?cycleId=${cycle.id}`), 401);
    };
    await MentorAuthorization.updateOne({ userId: other.user._id }, { status: 'SUSPENDED' });
    await refused(other);
    await MentorAuthorization.updateOne({ userId: mentor.user._id }, { status: 'REVOKED' });
    await refused(mentor);
    const unknown = await makeUser(w.url, 'MENTOR');
    await MentorAuthorization.deleteOne({ userId: unknown.user._id });
    await refused(unknown);
  });
  test('a child cannot use any mentor route', async () => {
    const mentorOnly = [['GET', `/roster?cycleId=${cycle.id}`], ['GET', '/requests'], ['GET', `${at()}/login`],
      ['POST', `${at()}/requests/approve-day`, { date: today(), requestIds: ['0'.repeat(24)] }], ['PATCH', `${at()}/participant`, { displayName: 'X' }]];
    for (const [method, path, data] of mentorOnly) expect(await child.api.call(method, path, data), 403);
  });

  const routesOf = (router, prefix) => router.stack.filter((l) => l.route).flatMap((l) => Object.keys(l.route.methods)
    .map((m) => [m.toUpperCase(), prefix + l.route.path.replace(/:\w+/g, '0'.repeat(24))]));
  test('every campaign and Admin route refuses strangers', async () => {
    const routes = [...routesOf(adminRoutes(w.config), '/admin'), ...routesOf(campaignRoutes(w.config), '')];
    assert.ok(routes.length > 40, `${routes.length}`);
    for (const [method, path] of routes) assert.equal((await new Client(w.url).call(method, path, method === 'GET' ? undefined : {})).status, 401, `${method} ${path}`);
  });
  test('every Admin route refuses mentors and children', async () => {
    for (const [method, path] of routesOf(adminRoutes(w.config), '/admin')) {
      for (const p of [mentor, child]) assert.equal((await p.api.call(method, path, method === 'GET' ? undefined : {})).status, 403, `${method} ${path}`);
    }
  });
});

test('consent history and withdrawal survive in the database unchanged', async () => {
  await consent(WITHDRAW);
  await consent(GRANT);
  const [first, second] = await ConsentRecord.find().sort({ createdAt: 1 }).lean();
  assert.deepEqual([first.reason, second.method, second.consentDate], ['Parent asked', 'PAPER_FORM', today()]);
});
