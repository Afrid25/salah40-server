// Quick attendance: per-prayer roster counts, and a mentor taking back their own record within two minutes.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { AuditLog, PrayerRecord } from '../src/models/index.js';
import { UNDO_WINDOW_MS, submit, undo } from '../src/services/attendance.js';
import { entry, makeCycle, makeParticipant, makeUser, startWorld, today } from './helpers.js';

const MOSQUE = { lat: 22.4968957, lng: 92.1989695 };
let w; let admin; let mentor; let other; let cycle; let child; let second;
before(async () => { w = await startWorld(); });
after(() => w.stop());
beforeEach(async () => {
  await w.reset();
  admin = await makeUser(w.url, 'ADMIN');
  mentor = await makeUser(w.url, 'MENTOR');
  other = await makeUser(w.url, 'MENTOR');
  cycle = await makeCycle(5);
  child = await makeParticipant(w.url, mentor, cycle);
  second = await makeParticipant(w.url, other, cycle);
});
const record = async (who, c, input) => {
  const res = await who.api.post(`/enrollments/${c.enrollment.id}/attendance`, entry(input));
  assert.equal(res.status, 200, res.text);
  return res.data;
};
const prayers = async () => (await mentor.api.get(`/roster?cycleId=${cycle.id}`)).meta.prayers;
const refused = async (work) => {
  try { await work; } catch (e) { return e.code; }
  return assert.fail('was not refused');
};

describe('roster prayer counts', () => {
  test('count verified mosque-congregation records per prayer, and what still waits', async () => {
    await record(mentor, child, { prayer: 'FAJR' });
    await record(other, second, { prayer: 'FAJR' });
    await record(mentor, child, { prayer: 'DHUHR', congregation: false });
    const asked = await child.api.post(`/enrollments/${child.enrollment.id}/attendance`, entry({ prayer: 'ISHA' }));
    assert.equal(asked.data.status, 'PENDING');
    const counts = await prayers();
    assert.deepEqual(counts.FAJR, { mosque: 2, pending: 0 });
    assert.deepEqual(counts.DHUHR, { mosque: 0, pending: 0 }, 'alone is not in congregation');
    assert.deepEqual(counts.ISHA, { mosque: 0, pending: 1 });
    assert.equal((await mentor.api.get(`/roster?cycleId=${cycle.id}`)).meta.total, 2);
  });

  test('are not sent for one participant, and never count another day', async () => {
    await record(mentor, child, { prayer: 'FAJR' });
    const one = await mentor.api.get(`/roster?enrollmentId=${child.enrollment.id}`);
    assert.equal(one.meta.prayers, undefined);
    await PrayerRecord.updateMany({}, { date: '2020-01-01' });
    assert.equal((await prayers()).FAJR.mosque, 0);
  });
});

describe('a mentor taking back their own record', () => {
  test('within two minutes voids it, is audited, and frees the prayer to be recorded again', async () => {
    const { id } = await record(mentor, child, { prayer: 'FAJR' });
    assert.equal((await prayers()).FAJR.mosque, 1);
    const res = await mentor.api.post(`/requests/${id}/undo`);
    assert.equal(res.status, 200, res.text);
    assert.equal((await prayers()).FAJR.mosque, 0);
    const voided = await PrayerRecord.findOne({ enrollmentId: child.enrollment._id, prayer: 'FAJR' });
    assert.equal(voided.verification, 'VOIDED');
    assert.equal(voided.history.length, 1);
    assert.equal(await AuditLog.countDocuments({ action: 'RECORD_UNDONE', targetId: voided.id }), 1);
    await record(mentor, child, { prayer: 'FAJR' });
    assert.equal((await prayers()).FAJR.mosque, 1);
  });

  test('after two minutes is refused, and the record stays', async () => {
    const { id } = await record(mentor, child, { prayer: 'FAJR' });
    const late = new Date(Date.now() + UNDO_WINDOW_MS + 1000);
    assert.equal(await refused(undo(mentor.user, id, late)), 'UNDO_EXPIRED');
    await undo(mentor.user, id, new Date(Date.now() + UNDO_WINDOW_MS - 5000));
  });

  test('is refused for another mentor, a child, and a record the child asked for', async () => {
    const { id } = await record(mentor, child, { prayer: 'FAJR' });
    assert.equal((await other.api.post(`/requests/${id}/undo`)).code, 'NOT_YOUR_RECORD');
    assert.equal((await child.api.post(`/requests/${id}/undo`)).status, 403);
    assert.equal((await admin.api.post(`/requests/${id}/undo`)).status, 403);
    const asked = await child.api.post(`/enrollments/${child.enrollment.id}/attendance`, entry({ prayer: 'DHUHR' }));
    assert.equal((await mentor.api.post(`/requests/${asked.data.id}/undo`)).status, 404);
    assert.equal((await prayers()).FAJR.mosque, 1);
  });

  test('cannot be repeated once voided', async () => {
    const { id } = await record(mentor, child, { prayer: 'FAJR' });
    assert.equal((await mentor.api.post(`/requests/${id}/undo`)).status, 200);
    assert.equal((await mentor.api.post(`/requests/${id}/undo`)).status, 404);
  });
});

describe('quick attendance keeps the prayer lock', () => {
  test('a prayer that has not started is refused, though a mentor records it', async () => {
    assert.equal((await admin.api.put('/admin/prayer-location', MOSQUE)).status, 200);
    const now = new Date(`${today()}T00:30:00+06:00`);
    assert.equal(await refused(submit(mentor.user, child.enrollment, entry({ prayer: 'ISHA' }), w.config, now)), 'PRAYER_NOT_STARTED');
    assert.equal(await PrayerRecord.countDocuments(), 0);
  });
});
