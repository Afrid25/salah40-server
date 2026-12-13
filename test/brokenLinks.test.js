// Production crash of 2026-12-12: a list entry whose linked document was gone reached the browser
// as null. Lists now leave such entries out, and an empty database answers every read with 200.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Participant, PrayerRecord, User } from '../src/models/index.js';
import { withLinks } from '../src/domain/links.js';
import { entry, makeCycle, makeParticipant, makeUser, startWorld, today } from './helpers.js';

let w; let admin; let mentor;
before(async () => { w = await startWorld(); });
after(() => w.stop());
beforeEach(async () => {
  await w.reset();
  admin = await makeUser(w.url, 'ADMIN');
  mentor = await makeUser(w.url, 'MENTOR');
});

const expect = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res));
  return res;
};
const record = (child) => PrayerRecord.create({
  enrollmentId: child.enrollment._id, date: today(), prayer: 'FAJR', kind: 'ON_TIME', location: 'MOSQUE', congregation: true,
  verification: 'VERIFIED', source: 'MENTOR', submittedBy: mentor.user._id, verifiedBy: mentor.user._id, submittedOn: today(), late: false,
});

describe('withLinks', () => {
  test('keeps only entries whose every path resolved', () => {
    const list = [{ a: { b: 1 } }, { a: null }, { a: { b: null } }, {}];
    assert.deepEqual(withLinks(list, 'a.b'), [{ a: { b: 1 } }]);
    assert.deepEqual(withLinks(list, 'a'), [{ a: { b: 1 } }, { a: { b: null } }]);
  });
});

describe('an empty database: only an Admin and a mentor', () => {
  test('every read the screens make answers 200 with nothing, never 409', async () => {
    const cycles = expect(await admin.api.get('/cycles')).data;
    assert.deepEqual([cycles.series, cycles.cycles], [null, []]);
    for (const path of ['/admin/waiting', '/admin/reviews', '/admin/audit', '/admin/mentors?limit=1', '/enrollments']) {
      expect(await admin.api.get(path));
    }
    for (const path of ['/cycles', '/requests', '/enrollments']) expect(await mentor.api.get(path));
    assert.deepEqual((await mentor.api.get('/requests')).data, []);
  });
});

describe('a list entry whose link is gone is left out, never sent as null', () => {
  let cycle; let kept; let lost;
  beforeEach(async () => {
    cycle = await makeCycle();
    kept = await makeParticipant(w.url, mentor, cycle);
    lost = await makeParticipant(w.url, mentor, cycle);
  });
  const goneParticipant = () => Participant.deleteOne({ _id: lost.participant._id });

  test('enrollments', async () => {
    await goneParticipant();
    const list = expect(await admin.api.get(`/enrollments?cycleId=${cycle.id}`)).data;
    assert.deepEqual(list.map((e) => e.participantId.displayName), [kept.participant.displayName]);
  });
  test('the roster and the ranking', async () => {
    await goneParticipant();
    const roster = expect(await mentor.api.get(`/roster?cycleId=${cycle.id}`)).data;
    assert.deepEqual(roster.map((e) => e.participant.displayName), [kept.participant.displayName]);
    const ranking = expect(await admin.api.get(`/admin/cycles/${cycle.id}/ranking`)).data;
    assert.deepEqual(ranking.map((e) => e.displayName), [kept.participant.displayName]);
  });
  test('requests waiting for a mentor', async () => {
    expect(await kept.api.post(`/enrollments/${kept.enrollment.id}/attendance`, entry()));
    expect(await lost.api.post(`/enrollments/${lost.enrollment.id}/attendance`, entry()));
    await goneParticipant();
    const list = expect(await mentor.api.get('/requests')).data;
    assert.deepEqual(list.map((r) => r.enrollmentId.participantId.displayName), [kept.participant.displayName]);
  });
  test('reviews for the Admin', async () => {
    const [a, b] = [await record(kept), await record(lost)];
    for (const rec of [a, b]) expect(await admin.api.post(`/admin/records/${rec.id}/flag`, { reason: 'Looks odd' }));
    await PrayerRecord.deleteOne({ _id: b._id });
    const list = expect(await admin.api.get('/admin/reviews')).data;
    assert.deepEqual(list.map((r) => String(r.recordId._id)), [a.id]);
  });
  test('mentors', async () => {
    const gone = await makeUser(w.url, 'MENTOR');
    await User.deleteOne({ _id: gone.user._id });
    const list = expect(await admin.api.get('/admin/mentors')).data;
    assert.deepEqual(list.map((m) => m.email), [mentor.user.email]);
  });
});
