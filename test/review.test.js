// Reviewing one participant at a time: their waiting requests, one day accepted together, and Qaza.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { AttendanceRequest, AuditLog, MentorAuthorization, PrayerRecord, QazaRecord, User } from '../src/models/index.js';
import { addDays } from '../src/domain/dates.js';
import { entry, makeCycle, makeParticipant, makeUser, startWorld, today } from './helpers.js';

let w; let admin; let mentor; let other; let cycle; let child; let friend;
before(async () => { w = await startWorld(); });
after(() => w.stop());
beforeEach(async () => {
  await w.reset();
  admin = await makeUser(w.url, 'ADMIN');
  mentor = await makeUser(w.url, 'MENTOR');
  other = await makeUser(w.url, 'MENTOR');
  cycle = await makeCycle();
  child = await makeParticipant(w.url, mentor, cycle);
  friend = await makeParticipant(w.url, mentor, cycle);
});

const yesterday = () => addDays(today(), -1);
const expect = (res, status, code) => {
  assert.equal(res.status, status, res.text);
  if (code) assert.equal(res.code, code);
  return res;
};
const send = async (c, extra) => expect(await c.api.post(`/enrollments/${c.enrollment.id}/attendance`, entry(extra)), 200).data.id;
const approveDay = (who, body, c = child) => who.api.post(`/enrollments/${c.enrollment.id}/requests/approve-day`, body);

describe('one day accepted together', () => {
  test("accepts the chosen ones, each saved and audited on its own, by a mentor who did not add the child", async () => {
    const ids = [await send(child, { prayer: 'FAJR' }), await send(child, { prayer: 'ASR' })];
    const kept = await send(child, { prayer: 'ISHA' }); // not chosen
    const res = expect(await approveDay(other, { date: today(), requestIds: ids }), 200);
    assert.deepEqual(res.data, { approved: ids, skipped: [] });
    const records = await PrayerRecord.find({ enrollmentId: child.enrollment._id }).lean();
    assert.deepEqual(records.map((r) => [r.prayer, String(r.verifiedBy)]).sort(), [['ASR', other.user.id], ['FAJR', other.user.id]]);
    const audits = await AuditLog.find({ action: 'ATTENDANCE_ACCEPTED' }).lean();
    assert.deepEqual(audits.map((a) => [a.targetId, String(a.actorId), a.details.bulk]).sort(), ids.map((id) => [id, other.user.id, true]).sort());
    assert.equal((await AttendanceRequest.findById(kept)).status, 'PENDING');
  });
  test('refuses mixed dates, and saves nothing', async () => {
    const ids = [await send(child, { prayer: 'FAJR' }), await send(child, { prayer: 'ASR', date: yesterday() })];
    expect(await approveDay(mentor, { date: today(), requestIds: ids }), 422, 'MIXED_DATES');
    assert.equal(await PrayerRecord.countDocuments(), 0);
  });
  test('skips what someone else decided first, says who, and repeating changes nothing', async () => {
    const [first, second] = [await send(child, { prayer: 'FAJR' }), await send(child, { prayer: 'ASR' })];
    expect(await mentor.api.post(`/requests/${first}/review`, { decision: 'REJECTED', reason: 'Not there' }), 200);
    const res = expect(await approveDay(other, { date: today(), requestIds: [first, second] }), 200);
    assert.deepEqual(res.data, { approved: [second], skipped: [{ id: first, status: 'REJECTED', by: mentor.user.name }] });
    const again = expect(await approveDay(other, { date: today(), requestIds: [first, second] }), 200);
    assert.deepEqual(again.data.approved, []);
    assert.equal(await PrayerRecord.countDocuments(), 1);
    assert.equal(await AuditLog.countDocuments({ action: 'ATTENDANCE_ACCEPTED' }), 1);
  });
  test("refuses another participant's request and a mentor's own", async () => {
    const theirs = await send(friend);
    expect(await approveDay(mentor, { date: today(), requestIds: [theirs] }), 404);
    const own = await send(child);
    await AttendanceRequest.updateOne({ _id: own }, { submittedBy: mentor.user._id });
    expect(await approveDay(mentor, { date: today(), requestIds: [own] }), 403, 'OWN_SUBMISSION');
    for (const requestIds of [[], ['nonsense'], Array(21).fill(own)]) expect(await approveDay(mentor, { date: today(), requestIds }), 400);
  });
  test('refuses a suspended mentor, the Admin and children', async () => {
    const id = await send(child);
    await MentorAuthorization.updateOne({ userId: other.user._id }, { status: 'SUSPENDED' });
    await User.updateOne({ _id: other.user._id }, { status: 'SUSPENDED' });
    expect(await approveDay(other, { date: today(), requestIds: [id] }), 401);
    for (const who of [admin, child]) expect(await approveDay(who, { date: today(), requestIds: [id] }), 403);
    assert.equal((await AttendanceRequest.findById(id)).status, 'PENDING');
  });
});

describe("one participant's queue", () => {
  test('lists only theirs, oldest day first, with who sent each and when', async () => {
    await send(child, { prayer: 'ASR' });
    await send(child, { prayer: 'ISHA', date: yesterday() });
    await send(friend);
    const res = expect(await other.api.get(`/requests?enrollmentId=${child.enrollment.id}`), 200);
    assert.deepEqual(res.data.map((r) => [r.date, r.prayer, r.late]), [[yesterday(), 'ISHA', true], [today(), 'ASR', false]]);
    assert.deepEqual([res.data[0].submittedBy.name, res.data[0].submittedOn, typeof res.data[0].createdAt], [child.user.name, today(), 'string']);
    assert.equal((await other.api.get('/requests')).data.length, 3);
    expect(await other.api.get('/requests?enrollmentId=nonsense'), 400);
  });
  test('names who recorded and verified each prayer, for mentors only', async () => {
    const id = await send(child);
    expect(await other.api.post(`/requests/${id}/review`, { decision: 'ACCEPTED' }), 200);
    const path = `/enrollments/${child.enrollment.id}/attendance?from=${today()}&to=${today()}`;
    const [record] = expect(await mentor.api.get(path), 200).data.records;
    assert.deepEqual([record.submittedBy.name, record.verifiedBy.name], [child.user.name, other.user.name]);
    const [own] = (await child.api.get(path)).data.records;
    assert.equal(typeof own.verifiedBy, 'string'); // an id only
  });
});

describe('a Qaza completion', () => {
  test('a second mentor to decide is told who accepted it', async () => {
    const qaza = await QazaRecord.create({ enrollmentId: child.enrollment._id, originalDate: yesterday(), prayer: 'FAJR', status: 'COMPLETION_PENDING', completedOn: today(), submittedOn: today(), submittedBy: child.user._id });
    const path = `/enrollments/${child.enrollment.id}/qaza/${qaza.id}/review`;
    const both = await Promise.all([mentor, other].map((m) => m.api.post(path, { accepted: true })));
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    const winner = both[0].status === 200 ? mentor : other;
    assert.deepEqual(both.find((r) => r.status === 409).details, { status: 'COMPLETED', by: winner.user.name });
    assert.equal(String((await QazaRecord.findById(qaza._id)).verifiedBy), winner.user.id);
  });
});
