// Quick attendance: per-prayer roster counts, and a mentor taking back their own record within two minutes.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { AuditLog, PrayerRecord } from '../src/models/index.js';
import { TAP_SKEW_MS, TAP_TRUST_MS, UNDO_WINDOW_MS, lockTime, submit, undo } from '../src/services/attendance.js';
import { addDays } from '../src/domain/dates.js';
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

describe('a tap made while the phone was offline', () => {
  const FAJR_TIME = () => new Date(`${today()}T05:30:00+06:00`);
  test('lockTime trusts a tap from the last 6 hours and counts up to 2 minutes of clock skew as now', () => {
    const now = new Date('2026-12-17T10:00:00Z');
    const at = (ms) => new Date(now.getTime() + ms).toISOString();
    assert.equal(lockTime(at(-60_000), now).toISOString(), at(-60_000));
    assert.equal(lockTime(at(-TAP_TRUST_MS), now).toISOString(), at(-TAP_TRUST_MS));
    assert.equal(lockTime(at(1000), now), now);
    assert.equal(lockTime(at(TAP_SKEW_MS), now), now);
    assert.equal(lockTime(undefined, now), now);
  });

  test('lockTime refuses a tap over 6 hours old or more than 2 minutes in the future', () => {
    const now = new Date('2026-12-17T10:00:00Z');
    const at = (ms) => new Date(now.getTime() + ms).toISOString();
    for (const ms of [-TAP_TRUST_MS - 1, TAP_SKEW_MS + 1, 60 * 60 * 1000]) {
      assert.throws(() => lockTime(at(ms), now), (e) => e.code === 'TAPPED_AT_OUT_OF_RANGE');
    }
  });

  test('a stale or future tappedAt is refused through the API with nothing saved', async () => {
    const url = `/enrollments/${child.enrollment.id}/attendance`;
    for (const ms of [-TAP_TRUST_MS - 60_000, TAP_SKEW_MS + 60_000]) {
      const res = await mentor.api.post(url, entry({ prayer: 'FAJR', tappedAt: new Date(Date.now() + ms).toISOString() }));
      assert.equal(res.status, 422, res.text);
    }
    assert.equal(await PrayerRecord.countDocuments({ enrollmentId: child.enrollment._id }), 0);
  });

  test('is checked against when it was tapped: a tap before the prayer began is refused when synced later', async () => {
    assert.equal((await admin.api.put('/admin/prayer-location', MOSQUE)).status, 200);
    const syncedAt = new Date(FAJR_TIME().getTime() + 60 * 60 * 1000);
    const early = new Date(`${today()}T03:00:00+06:00`).toISOString();
    assert.equal(await refused(submit(mentor.user, child.enrollment, entry({ prayer: 'FAJR', tappedAt: early }), w.config, syncedAt)), 'PRAYER_NOT_STARTED');
    const fine = await submit(mentor.user, child.enrollment, entry({ prayer: 'FAJR', tappedAt: FAJR_TIME().toISOString() }), w.config, syncedAt);
    assert.equal(fine.status, 'ACCEPTED');
  });

  test('the same key synced twice is saved once', async () => {
    const input = entry({ prayer: 'FAJR', tappedAt: new Date(Date.now() - 60_000).toISOString() });
    const url = `/enrollments/${child.enrollment.id}/attendance`;
    const first = await mentor.api.post(url, input);
    const again = await mentor.api.post(url, input);
    assert.equal(first.status, 200, first.text);
    assert.equal(again.status, 200, again.text);
    assert.equal(again.data.id, first.data.id);
    assert.equal(await PrayerRecord.countDocuments({ enrollmentId: child.enrollment._id }), 1);
  });

  test('a bad tappedAt is refused as invalid input', async () => {
    const res = await mentor.api.post(`/enrollments/${child.enrollment.id}/attendance`, entry({ tappedAt: 'yesterday' }));
    assert.equal(res.status, 400);
  });

  test('a record synced after its date passed is still late', async () => {
    const date = addDays(today(), -1);
    const res = await mentor.api.post(`/enrollments/${child.enrollment.id}/attendance`, entry({ date, tappedAt: new Date(Date.now() - 3600_000).toISOString() }));
    assert.equal(res.status, 200, res.text);
    assert.equal(res.data.late, true);
  });
});
