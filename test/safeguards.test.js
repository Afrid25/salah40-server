// Ranking precedence, taking part without a consent record (BR-62), and children's privacy.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { AuditLog, ConsentRecord, Cycle, Enrollment, MentorAuthorization, Participant, PrayerRecord, User } from '../src/models/index.js';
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
/** The Admin's two-step deletion, which archives: how a guardian's objection is handled now. */
const remove = async (c = child) => {
  const { id } = (await admin.api.post(`/admin/participants/${c.participant.id}/deletion`)).data;
  await admin.api.post(`/admin/deletions/${id}/acknowledge`);
  expect(await admin.api.post(`/admin/deletions/${id}/execute`, { phrase: 'DELETE', reason: 'Guardian objected' }), 200);
};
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

describe('consent is not required (BR-62)', () => {
  const born = () => `${Number(cycle.startDate.slice(0, 4)) - 10}-01-01`;
  /** As saved before BR-62: no consent field at all, an unknown PENDING, or WITHDRAWN with a ConsentRecord. */
  const LEGACY = { missing: { $unset: { consentStatus: 1 } }, pending: { $set: { consentStatus: 'PENDING' } }, withdrawn: { $set: { consentStatus: 'WITHDRAWN' } } };
  const legacy = async (kind, c) => {
    await Participant.collection.updateOne({ _id: c.participant._id }, LEGACY[kind]);
    if (kind === 'withdrawn') {
      await ConsentRecord.create({ participantId: c.participant._id, status: 'WITHDRAWN', reason: 'Parent asked', recordedBy: admin.user._id });
      await User.updateOne({ _id: c.user._id }, { status: 'SUSPENDED' }); // what a withdrawal did to the login
    }
    return c;
  };
  const stored = async () => (await Participant.collection.find({}, { projection: { consentStatus: 1 } }).sort({ _id: 1 }).toArray()).map((p) => p.consentStatus ?? 'missing');

  test('children without consent are recorded, report, sign in, are reviewed and are ranked; their history is left alone', async () => {
    const children = [await legacy('missing', child), await legacy('pending', await makeParticipant(w.url, mentor, cycle)), await legacy('withdrawn', await makeParticipant(w.url, mentor, cycle))];
    const before = await stored();
    for (const [i, c] of children.entries()) {
      expect(await signIn(w.url, c.user).then((api) => api.get('/cycles')), 200);
      expect(await new Client(w.url).childSignIn(c.user.username), 200);
      expect(await mentor.api.post(`${at(c)}/attendance`, entry({ prayer: PRAYERS[i] })), 200);
      const own = expect(await c.api.post(`${at(c)}/attendance`, entry({ prayer: 'ISHA' })), 200);
      assert.equal(own.data.status, 'PENDING');
      expect(await mentor.api.post(`/requests/${own.data.id}/review`, { decision: 'ACCEPTED' }), 200);
      expect(await admin.api.put(`/admin/participants/${c.participant.id}/public-name`, { publicName: `Falcon ${i}` }), 200);
    }
    const seen = (await mentor.api.get(`/cycles/${cycle.id}/top`)).data.map((e) => e.label).sort();
    assert.deepEqual(seen, ['Falcon 0', 'Falcon 1', 'Falcon 2']);
    expect(await admin.api.put(`/admin/participants/${child.participant.id}/public-name`, { publicName: null }), 200);
    assert.ok((await mentor.api.get(`/cycles/${cycle.id}/top`)).data.some((e) => e.label === child.participant.publicCode));
    assert.equal(await PrayerRecord.countDocuments({ verification: 'VERIFIED' }), 6);
    assert.deepEqual(await stored(), before);
    assert.deepEqual(before, ['missing', 'PENDING', 'WITHDRAWN']);
    assert.equal(await ConsentRecord.countDocuments(), 1);
    assert.equal(await AuditLog.countDocuments({ action: /^CONSENT_/ }), 0);
  });
  test('a new child takes part, gets a login without any tick, and can be enrolled again', async () => {
    const { id, enrollmentId } = (await mentor.api.post('/participants', { displayName: 'New Child', birthDate: born(), cycleId: cycle.id })).data;
    await Participant.collection.updateOne({ _id: Participant.castObject({ _id: id })._id }, { $set: { consentStatus: 'PENDING' } });
    expect(await mentor.api.post(`/enrollments/${enrollmentId}/attendance`, entry()), 200);
    expect(await mentor.api.post(`/enrollments/${enrollmentId}/login`, { username: 'new.heron', password: 'correct horse battery' }), 200);
    expect(await new Client(w.url).childSignIn('new.heron', 'correct horse battery'), 200);
    const next = await makeCycle(-3);
    expect(await admin.api.post('/admin/enrollments', { participantId: id, cycleId: next.id, mentorId: mentor.user.id }), 200);
    assert.equal(await ConsentRecord.countDocuments(), 0);
  });
  test('an older page that still sends the consent tick is not refused', async () => {
    const { enrollmentId } = (await mentor.api.post('/participants', { displayName: 'Karim Old', birthDate: born(), cycleId: cycle.id })).data;
    expect(await mentor.api.post(`/enrollments/${enrollmentId}/login`, { username: 'old.page', password: 'correct horse battery', consent: true }), 200);
    assert.equal(await ConsentRecord.countDocuments(), 0);
  });
  test('the consent routes are gone; a guardian objection is an archive, which still ends everything', async () => {
    for (const method of ['GET', 'POST']) expect(await admin.api.call(method, `/admin/participants/${child.participant.id}/consent`, method === 'POST' ? { status: 'GRANTED' } : undefined), 404);
    await remove();
    expect(await child.api.get('/cycles'), 401);
    expect(await new Client(w.url).childSignIn(child.user.username), 403, 'ACCESS_ENDED');
    expect(await mentor.api.post(`${at()}/attendance`, entry()), 404);
    expect(await admin.api.post(`/admin/participants/${child.participant.id}/restore`, { reason: 'Mistake' }), 200);
    assert.equal((await User.findById(child.user._id)).status, 'ACTIVE');
    expect(await new Client(w.url).childSignIn(child.user.username), 200);
  });
  test('registration stays behind its switch', async () => {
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
  test('a deleted child is hidden at once, without moving anyone else', async () => {
    const friend = await makeParticipant(w.url, mentor, cycle);
    await save(child, [[today(), 'FAJR'], [today(), 'ASR']]);
    await save(friend, [[today(), 'FAJR']]);
    await nickname('Falcon');
    assert.equal((await top(friend)).length, 2);
    await remove();
    assert.deepEqual((await top(friend)).map((t) => [t.rank, t.mine]), [[2, true]]);
    expect(await nickname('Falcon'), 404);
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
    await remove();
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
