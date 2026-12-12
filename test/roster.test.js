// GET /roster: a mentor's own list, with a login flag and one day's prayers. Read only.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { AuditLog, Enrollment, Participant, QazaRecord } from '../src/models/index.js';
import { addDays } from '../src/domain/dates.js';
import { Client, entry, makeCycle, makeParticipant, makeUser, qazaEntry, startWorld, today } from './helpers.js';

let w; let admin; let mentor; let other; let cycle; let withLogin; let noLogin;
before(async () => { w = await startWorld(); });
after(() => w.stop());
beforeEach(async () => {
  await w.reset();
  admin = await makeUser(w.url, 'ADMIN');
  mentor = await makeUser(w.url, 'MENTOR');
  other = await makeUser(w.url, 'MENTOR');
  cycle = await makeCycle();
  withLogin = await makeParticipant(w.url, mentor, cycle);
  const participant = await Participant.create({ code: 'S40-NEW', publicCode: 'P-NEW', displayName: 'Rahim Uddin', birthDate: addDays(today(), -365 * 9) });
  noLogin = { participant, enrollment: await Enrollment.create({ participantId: participant._id, cycleId: cycle._id, mentorId: mentor.user._id, enrolledOn: cycle.startDate }) };
  await makeParticipant(w.url, other, cycle); // someone else's
});

const roster = (who = mentor, query = `cycleId=${cycle.id}`) => who.api.get(`/roster?${query}`);
const find = (res, c) => res.data.find((e) => e._id === c.enrollment.id);

describe('a mentor\'s roster', () => {
  test('lists only their own, newest first, with the count and the day shown', async () => {
    const res = await roster();
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.data.map((e) => e._id), [noLogin.enrollment.id, withLogin.enrollment.id]);
    assert.equal(res.meta.total, 2);
    assert.equal(res.meta.date, today());
    assert.equal((await roster(other)).meta.total, 1);
  });

  test('says who has a login, and never sends a password, birth date or user id', async () => {
    const res = await roster();
    assert.equal(find(res, withLogin).username, withLogin.user.username);
    assert.equal(find(res, noLogin).username, null);
    assert.deepEqual(Object.keys(find(res, noLogin).participant).sort(), ['archived', 'code', 'consentStatus', 'displayName']);
    assert.doesNotMatch(res.text, /password|birthDate|userId|\$argon/i);
  });

  test('marks who is of campaign age on the cycle\'s first day', async () => {
    await Participant.updateOne({ _id: noLogin.participant._id }, { birthDate: addDays(cycle.startDate, -365 * 17) });
    const res = await roster();
    assert.equal(find(res, withLogin).eligible, true);
    assert.equal(find(res, noLogin).eligible, false);
  });

  test("shows today's verified, waiting and Qaza prayers, in the attendance route's shape", async () => {
    assert.equal((await mentor.api.post(`/enrollments/${withLogin.enrollment.id}/attendance`, entry())).status, 200);
    assert.equal((await mentor.api.post(`/enrollments/${withLogin.enrollment.id}/attendance`, qazaEntry({ prayer: 'DHUHR' }))).status, 200);
    assert.equal((await withLogin.api.post(`/enrollments/${withLogin.enrollment.id}/attendance`, entry({ prayer: 'ASR' }))).status, 200);
    await withLogin.api.post(`/enrollments/${withLogin.enrollment.id}/attendance`, entry({ prayer: 'ISHA', date: addDays(today(), -1) })); // another day
    const { day } = find(await roster(), withLogin);
    assert.deepEqual(day.records.map((r) => [r.prayer, r.kind]).sort(), [['DHUHR', 'QAZA'], ['FAJR', 'ON_TIME']]);
    assert.deepEqual(day.pending, [{ prayer: 'ASR' }]);
    assert.deepEqual(day.qazas, [{ prayer: 'DHUHR', status: 'DUE' }]);
    assert.equal(await QazaRecord.countDocuments(), 1);
    assert.deepEqual(find(await roster(), noLogin).day, { records: [], pending: [], qazas: [] });
  });

  test('shows the last day once the cycle is over', async () => {
    const ended = await makeCycle(60);
    const res = await roster(mentor, `cycleId=${ended.id}`);
    assert.equal(res.meta.date, ended.endDate);
    assert.deepEqual(res.data, []);
  });

  test('flags a deleted participant rather than hiding them', async () => {
    await Participant.updateOne({ _id: noLogin.participant._id }, { archivedAt: new Date() });
    assert.equal(find(await roster(), noLogin).participant.archived, true);
  });

  test('hides the login of a child who has moved to another mentor since', async () => {
    const next = await makeCycle(-3);
    await Enrollment.create({ participantId: withLogin.participant._id, cycleId: next._id, mentorId: other.user._id, enrolledOn: next.startDate });
    assert.equal(find(await roster(), withLogin).username, undefined);
  });

  test('pages through the list', async () => {
    const first = await roster(mentor, `cycleId=${cycle.id}&limit=1`);
    const second = await roster(mentor, `cycleId=${cycle.id}&limit=1&page=2`);
    assert.deepEqual([first.data.length, second.data.length, first.meta.total], [1, 1, 2]);
    assert.notEqual(first.data[0]._id, second.data[0]._id);
  });

  test('is for mentors only, needs a cycle, and changes nothing', async () => {
    const audits = await AuditLog.countDocuments();
    for (const [who, status] of [[admin, 403], [withLogin, 403], [{ api: new Client(w.url) }, 401]]) assert.equal((await roster(who)).status, status);
    for (const query of ['', 'cycleId=nonsense', 'cycleId[$ne]=1']) assert.equal((await roster(mentor, query)).status, 400, query);
    assert.equal((await roster(mentor, 'cycleId=0123456789abcdef01234567')).status, 404);
    assert.equal(await AuditLog.countDocuments({ action: { $ne: 'ACCESS_REFUSED' } }), audits);
  });
});
