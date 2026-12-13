// Everyone after Fajr at once: two people writing the same prayer, double clicks and repeated requests.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { AttendanceRequest, AuditLog, PrayerRecord } from '../src/models/index.js';
import { todayIn } from '../src/domain/dates.js';
import { entry, makeCycle, makeParticipant, makeUser, startWorld } from './helpers.js';

let w; let mentor; let other; let child;
before(async () => {
  w = await startWorld();
  mentor = await makeUser(w.url, 'MENTOR');
  other = await makeUser(w.url, 'MENTOR');
  child = await makeParticipant(w.url, mentor, await makeCycle());
});
after(() => w.stop());
beforeEach(() => Promise.all([PrayerRecord.deleteMany({}), AttendanceRequest.deleteMany({}), AuditLog.deleteMany({})]));
const path = () => `/enrollments/${child.enrollment.id}/attendance`;
/** Whatever holds the slot: verified records plus waiting submissions. */
const holders = async () => (await PrayerRecord.countDocuments({ verification: 'VERIFIED' })) + (await AttendanceRequest.countDocuments({ status: 'PENDING' }));

describe('the same prayer written twice at once', () => {
  test('two mentors: one is saved, the other is told it is taken', async () => {
    const both = await Promise.all([mentor, other].map((m) => m.api.post(path(), entry())));
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    assert.equal(both.find((r) => r.status === 409).code, 'SLOT_TAKEN');
    assert.equal(await PrayerRecord.countDocuments(), 1);
    assert.equal(await holders(), 1);
  });

  test('a child submitting while a mentor records it: exactly one holds the slot', async () => {
    const both = await Promise.all([child.api.post(path(), entry()), mentor.api.post(path(), entry())]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    assert.equal(both.find((r) => r.status === 409).code, 'SLOT_TAKEN');
    assert.equal(await holders(), 1);
  });

  test('a double click sends one request key twice: both answers name the same saved entry', async () => {
    const same = entry();
    const both = await Promise.all([child.api.post(path(), same), child.api.post(path(), same)]);
    assert.deepEqual(both.map((r) => r.status), [200, 200], both.map((r) => r.text).join(' | '));
    assert.equal(both[0].data.id, both[1].data.id);
    assert.equal(await AttendanceRequest.countDocuments(), 1);
    assert.equal(await AuditLog.countDocuments({ action: 'ATTENDANCE_SUBMITTED' }), 1);
  });

  test('a retried request after it succeeded changes nothing', async () => {
    const same = entry();
    const first = await mentor.api.post(path(), same);
    const again = await mentor.api.post(path(), same);
    assert.deepEqual([first.status, again.status], [200, 200]);
    assert.equal(first.data.id, again.data.id);
    assert.equal(await PrayerRecord.countDocuments(), 1);
  });

  test('ten different prayers from ten children at once all succeed', async () => {
    const cycle = await makeCycle(3);
    const kids = await Promise.all(Array.from({ length: 10 }, () => makeParticipant(w.url, mentor, cycle)));
    const all = await Promise.all(kids.map((k) => k.api.post(`/enrollments/${k.enrollment.id}/attendance`, entry())));
    assert.deepEqual(all.map((r) => r.status), Array(10).fill(200));
  });
});

describe('"today" in Bangladesh', () => {
  const dhaka = (iso) => todayIn('Asia/Dhaka', new Date(iso));
  test('midnight in Dhaka is 18:00 UTC the day before', () => {
    assert.equal(dhaka('2026-12-31T17:59:59Z'), '2026-12-31');
    assert.equal(dhaka('2026-12-31T18:00:00Z'), '2027-01-01');
  });
  test('Fajr (about 05:15 in Dhaka) is already the next day, although UTC is still on the day before', () => {
    assert.equal(dhaka('2026-12-31T23:15:00Z'), '2027-01-01');
  });
  test('06:00 in Dhaka is midnight UTC; both agree on the date', () => {
    assert.equal(dhaka('2027-01-01T00:00:00Z'), '2027-01-01');
  });
  test('Isha at 20:00 in Dhaka still counts for that day', () => {
    assert.equal(dhaka('2027-01-01T14:00:00Z'), '2027-01-01');
  });
});
