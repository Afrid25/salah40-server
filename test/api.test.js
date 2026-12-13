import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { AttendanceRequest, AuditLog, Cycle, Enrollment, Milestone, Participant, PrayerRecord, QazaRecord, Review, Series, Session, User } from '../src/models/index.js';
import { PRAYERS } from '../src/domain/rules.js';
import { addDays, cycleEnd, diffDays } from '../src/domain/dates.js';
import { rollCycles } from '../src/services/cycles.js';
import { privateCsv } from '../src/services/results.js';
import { loadConfig } from '../src/config.js';
import { AUTH_ENV, Client, entry, makeCycle, makeParticipant, makeUser, qazaEntry, startWorld, today } from './helpers.js';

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
const submit = (person, extra, c) => person.api.post(`${at(c)}/attendance`, entry(extra));
const expect = (res, status, code) => {
  assert.equal(res.status, status, JSON.stringify(res));
  if (code) assert.equal(res.code, code);
  return res;
};
const record = (c, date, prayer, extra = {}) => PrayerRecord.create({
  enrollmentId: c.enrollment._id, date, prayer, kind: 'ON_TIME', location: 'MOSQUE', congregation: true, verification: 'VERIFIED',
  source: 'MENTOR', submittedBy: mentor.user._id, verifiedBy: mentor.user._id, submittedOn: date, late: false, ...extra,
});

describe('configuration', () => {
  const good = { MONGODB_URI: 'x', APP_ORIGIN: 'https://a.example', ...AUTH_ENV };
  test('registering children is off by default', () => {
    assert.equal(loadConfig(good).MINOR_REGISTRATION_ENABLED, false);
  });
  test('production needs https', () => {
    const production = { ...good, NODE_ENV: 'production', ADMIN_EMAILS: 'a@example.com', SMTP_URL: 'smtps://u:p@smtp.example.com', MAIL_FROM: 'a@example.com', CRON_SECRET: 'c'.repeat(32), PROXY_SECRET: 'p'.repeat(32), PRAYER_LAT: '22.5', PRAYER_LNG: '92.2' };
    assert.ok(loadConfig(production));
    assert.throws(() => loadConfig({ ...production, APP_ORIGIN: 'http://a.example' }), /https/);
  });
});

describe('sign-in and security', () => {
  test('a child signs in, with an HTTP-only lax cookie', async () => {
    const c = new Client(w.url);
    const res = expect(await c.childSignIn(child.user.username), 200);
    assert.match(res.cookie, /HttpOnly/);
    assert.match(res.cookie, /SameSite=Lax/);
    assert.deepEqual((await c.get('/me')).data, { id: child.user.id, name: child.user.name, role: 'PARTICIPANT', language: 'bn', username: child.user.username });
  });
  test('the same error for unknown users and wrong passwords', async () => {
    const replies = [await new Client(w.url).childSignIn('nobody'), await new Client(w.url).childSignIn(child.user.username, 'wrong')];
    assert.deepEqual(replies.map((r) => r.status), [401, 401]);
    assert.equal(replies[0].text, replies[1].text);
  });
  test('a hidden email cannot be used instead of the username', async () => {
    expect(await new Client(w.url).post('/auth/sign-in/email', { email: child.user.email, password: 'correct horse battery' }), 401);
    expect(await new Client(w.url).childSignIn(child.user.email), 422);
  });
  test('a change from any other page is refused', async () => {
    for (const origin of ['https://evil.example', 'null', 'http://localhost:3000.evil.example', '']) {
      expect(await mentor.api.call('POST', `${at()}/attendance`, entry(), { origin }), 403, 'ORIGIN');
      expect(await mentor.api.call('PATCH', '/me/language', { language: 'en' }, { origin }), 403, 'ORIGIN');
      expect(await admin.api.call('PUT', `/admin/participants/${child.participant.id}/public-name`, { publicName: 'X' }, { origin }), 403, 'ORIGIN');
      expect(await new Client(w.url).call('POST', '/auth/sign-in/username', { username: 'a', password: 'b' }, { origin }), 403, 'ORIGIN');
    }
    assert.equal(await PrayerRecord.countDocuments(), 0);
    expect(await mentor.api.call('GET', '/me', undefined, { origin: 'https://evil.example' }), 200); // reading changes nothing
  });
  test('query operators in input are refused', async () => {
    expect(await new Client(w.url).post('/auth/sign-in/username', { username: { $ne: null }, password: 'x' }), 400);
  });
  test('signing out ends the session', async () => {
    const { cookie } = child.api;
    expect(await child.api.post('/auth/sign-out'), 200);
    expect(await new Client(w.url, cookie).get('/cycles'), 401);
    assert.equal(await Session.countDocuments({ userId: child.user._id }), 0);
  });
  test('a forged or expired session is nobody', async () => {
    const forged = new Client(w.url, child.api.cookie.replace(/.{6}$/, 'AAAAAA'));
    assert.equal((await forged.get('/me')).data, null);
    await Session.updateMany({ userId: child.user._id }, { expiresAt: new Date(0) });
    assert.equal((await child.api.get('/me')).data, null);
  });
  test('a suspended Admin and an archived child are refused on the next request', async () => {
    await User.updateOne({ _id: admin.user._id }, { status: 'SUSPENDED' });
    expect(await admin.api.get('/cycles'), 401);
    await Participant.updateOne({ _id: child.participant._id }, { archivedAt: new Date() });
    expect(await child.api.get('/cycles'), 401);
  });
  test('the old sign-in routes are gone', async () => {
    for (const path of ['login', 'accept-invite', 'activate', 'register-tracker', 'mfa/setup', 'password/forgot', 'mfa/recover']) expect(await new Client(w.url).post(`/legacy-auth/${path}`), 404);
  });
  test('nobody else can authorize a mentor', async () => {
    for (const p of [mentor, child]) expect(await p.api.post('/admin/mentors', { email: 'x@example.com', name: 'X' }), 403);
    expect(await new Client(w.url).post('/admin/mentors', { email: 'x@example.com', name: 'X' }), 401);
    assert.ok(await AuditLog.exists({ action: 'ACCESS_REFUSED' }));
  });
});

describe('eligibility and accounts', () => {
  const born = (years) => `${Number(cycle.startDate.slice(0, 4)) - years}-01-01`;
  const create = (person, birthDate, extra = {}) => person.api.post('/participants', { displayName: 'রহিম', birthDate, cycleId: cycle.id, ...extra });
  for (const [age, status] of [[6, 422], [7, 200], [15, 200], [16, 422], [17, 422], [18, 422]]) {
    test(`age ${age} campaign registration gives ${status}`, async () => expect(await create(mentor, born(age)), status));
  }
  test('the mentor who creates a participant becomes their mentor', async () => {
    const { data } = await create(mentor, born(10));
    assert.ok((await Enrollment.findById(data.enrollmentId)).mentorId.equals(mentor.user._id));
  });
  test('registration of minors stays closed until switched on', async () => {
    const c = new Client(await w.with({ MINOR_REGISTRATION_ENABLED: false }), mentor.api.cookie);
    expect(await c.post('/participants', { displayName: 'A', birthDate: born(10), cycleId: cycle.id }), 422, 'MINOR_REGISTRATION_DISABLED');
  });
  test('Admin is warned of a duplicate; a mentor learns nothing', async () => {
    await create(mentor, born(10));
    expect(await create(admin, born(10), { mentorId: mentor.user.id }), 409, 'POSSIBLE_DUPLICATE');
    expect(await create(other, born(10)), 200);
    assert.ok(await AuditLog.exists({ action: 'POSSIBLE_DUPLICATE' }));
  });
});

describe('attendance', () => {
  test("a mentor's entry is verified at once; a participant's waits", async () => {
    assert.equal(expect(await submit(mentor), 200).data.status, 'ACCEPTED');
    assert.equal(expect(await submit(child, { prayer: 'ASR' }), 200).data.status, 'PENDING');
    assert.deepEqual((await child.api.get(`${at()}/progress`)).data.counts, { mosque: 1, home: 0, total: 1 });
  });
  test('nobody can choose their own verification status', async () => {
    expect(await submit(child, { status: 'ACCEPTED' }), 400);
    expect(await submit(child, { source: 'MENTOR' }), 400);
  });
  test('a mentor accepts a participant submission once', async () => {
    const { id } = (await submit(child)).data;
    expect(await mentor.api.post(`/requests/${id}/review`, { decision: 'ACCEPTED' }), 200);
    expect(await mentor.api.post(`/requests/${id}/review`, { decision: 'ACCEPTED' }), 409);
    const saved = await PrayerRecord.findOne();
    assert.ok(saved.verifiedBy.equals(mentor.user._id) && saved.submittedBy.equals(child.user._id));
  });
  test('two simultaneous reviews: one wins', async () => {
    const { id } = (await submit(child)).data;
    const results = await Promise.all(['ACCEPTED', 'REJECTED'].map((decision) => mentor.api.post(`/requests/${id}/review`, { decision, reason: 'Not there' })));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  });
  test('rejecting needs a reason, and frees the slot', async () => {
    const { id } = (await submit(child)).data;
    expect(await mentor.api.post(`/requests/${id}/review`, { decision: 'REJECTED' }), 400);
    expect(await mentor.api.post(`/requests/${id}/review`, { decision: 'REJECTED', reason: 'Was absent' }), 200);
    expect(await submit(child), 200);
  });
  test('any active mentor may review, but never their own, and never the Admin or a child', async () => {
    const { id } = (await submit(child)).data;
    for (const p of [admin, child]) expect(await p.api.post(`/requests/${id}/review`, { decision: 'ACCEPTED' }), 403);
    expect(await other.api.post(`/requests/${id}/review`, { decision: 'ACCEPTED' }), 200); // not the one who added the child
    const record = await PrayerRecord.findOne({ requestId: id });
    assert.deepEqual([String(record.verifiedBy), String(record.submittedBy)], [other.user.id, child.user.id]);
    assert.ok(await AuditLog.exists({ action: 'ATTENDANCE_ACCEPTED', actorId: other.user._id, targetId: id }));
    const own = (await submit(child, { prayer: 'ASR' })).data.id;
    await AttendanceRequest.updateOne({ _id: own }, { submittedBy: mentor.user._id });
    expect(await mentor.api.post(`/requests/${own}/review`, { decision: 'ACCEPTED' }), 403, 'OWN_SUBMISSION');
  });
  test('a second mentor to decide is told who decided first, and nothing is saved twice', async () => {
    const { id } = (await submit(child)).data;
    expect(await mentor.api.post(`/requests/${id}/review`, { decision: 'ACCEPTED' }), 200);
    const late = expect(await other.api.post(`/requests/${id}/review`, { decision: 'REJECTED', reason: 'Not there' }), 409, 'ALREADY_REVIEWED');
    assert.deepEqual(late.details, { status: 'ACCEPTED', by: mentor.user.name });
    const { id: next } = (await submit(child, { prayer: 'ASR' })).data;
    const both = await Promise.all([mentor, other].map((m) => m.api.post(`/requests/${next}/review`, { decision: 'ACCEPTED' })));
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    const winner = both[0].status === 200 ? mentor : other;
    assert.equal(both.find((r) => r.status === 409).details.by, winner.user.name);
    assert.equal(await PrayerRecord.countDocuments({ enrollmentId: child.enrollment._id }), 2);
    assert.equal(await AuditLog.countDocuments({ action: 'ATTENDANCE_ACCEPTED' }), 2);
  });
  test('every active mentor sees every child; a child sees only their own', async () => {
    const theirs = await makeParticipant(w.url, other, cycle); // added by another mentor
    for (const path of ['progress', 'qaza', `attendance?from=${today()}&to=${today()}`]) {
      expect(await mentor.api.get(`${at(theirs)}/${path}`), 200);
      expect(await child.api.get(`${at(theirs)}/${path}`), 404);
    }
    expect(await submit(mentor, {}, theirs), 200);
    expect(await submit(child, {}, theirs), 404);
    assert.equal((await mentor.api.get(`${at(theirs)}/progress`)).data.addedBy, other.user.name);
    assert.equal((await child.api.get(`${at()}/progress`)).data.addedBy, undefined);
    expect(await mentor.api.get(`/enrollments/${'0'.repeat(24)}/progress`), 404);
    assert.equal((await mentor.api.get('/enrollments')).data.length, 2);
    assert.equal((await child.api.get('/enrollments')).data.length, 1);
    assert.equal((await admin.api.get('/enrollments')).data.length, 2);
    expect(await admin.api.get(`${at()}/attendance?from=${today()}&to=${today()}`), 200);
    assert.ok(await AuditLog.exists({ action: 'HISTORY_VIEWED' }));
  });
  test('Admin cannot submit attendance', async () => expect(await submit(admin), 403));
  test('a late entry keeps both dates', async () => {
    const date = addDays(today(), -2);
    await submit(mentor, { date });
    const { date: d, submittedOn, late } = await PrayerRecord.findOne();
    assert.deepEqual([d, submittedOn, late], [date, today(), true]);
  });
  test('dates outside the cycle, in the future or before enrollment are refused', async () => {
    await Enrollment.updateOne({ _id: child.enrollment._id }, { enrolledOn: addDays(today(), -2) });
    expect(await submit(mentor, { date: addDays(cycle.startDate, -1) }), 422, 'DATE_NOT_ALLOWED');
    expect(await submit(mentor, { date: addDays(today(), 1) }), 422, 'DATE_NOT_ALLOWED');
    expect(await submit(mentor, { date: addDays(today(), -3) }), 422, 'BEFORE_ENROLLMENT');
  });
  test('home congregation is refused', async () => expect(await submit(mentor, { location: 'HOME' }), 400));
  test('mosque and home are counted separately, once each', async () => {
    for (const prayer of PRAYERS) await submit(mentor, { prayer, ...(prayer === 'FAJR' && { location: 'HOME', congregation: false }) });
    expect(await submit(mentor, { prayer: 'FAJR' }), 409, 'SLOT_TAKEN');
    assert.deepEqual((await child.api.get(`${at()}/progress`)).data.counts, { mosque: 4, home: 1, total: 5 });
  });
  test('a repeated request is saved once', async () => {
    const same = entry();
    const [a, b] = [await mentor.api.post(`${at()}/attendance`, same), await mentor.api.post(`${at()}/attendance`, same)];
    assert.equal(a.data.id, b.data.id);
    assert.equal(await PrayerRecord.countDocuments(), 1);
  });
  test('ten simultaneous entries for one prayer save one', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => submit(mentor)));
    assert.equal(results.filter((r) => r.status === 200).length, 1, results.map((r) => r.status).join());
    assert.equal(await PrayerRecord.countDocuments(), 1);
  });
});

describe('Qaza and milestones', () => {
  test('a participant completes Qaza; a mentor confirms', async () => {
    const date = addDays(today(), -1);
    await mentor.api.post(`${at()}/attendance`, qazaEntry({ date }));
    const [qaza] = (await child.api.get(`${at()}/qaza`)).data;
    const path = `${at()}/qaza/${qaza._id}`;
    expect(await child.api.post(`${path}/complete`, { completedOn: addDays(date, -1) }), 422);
    assert.equal(expect(await child.api.post(`${path}/complete`, { completedOn: today() }), 200).data.status, 'COMPLETION_PENDING');
    expect(await child.api.post(`${path}/review`, { accepted: true }), 403);
    assert.equal(expect(await mentor.api.post(`${path}/review`, { accepted: true }), 200).data.status, 'COMPLETED');
    const p = (await child.api.get(`${at()}/progress`)).data;
    assert.deepEqual([p.counts.total, p.metrics.onTimeMosqueCount, p.qaza.completed], [0, 0, 1]);
  });
  test('a mentor cannot confirm their own completion', async () => {
    const q = await QazaRecord.create({ enrollmentId: child.enrollment._id, originalDate: today(), prayer: 'FAJR', status: 'COMPLETION_PENDING', submittedBy: mentor.user._id });
    expect(await mentor.api.post(`${at()}/qaza/${q.id}/review`, { accepted: true }), 409);
  });
  test('a milestone shows once, and only for verified days', async () => {
    await Cycle.deleteMany({});
    cycle = await makeCycle(10);
    child = await makeParticipant(w.url, mentor, cycle);
    for (let d = 0; d < 7; d += 1) for (const p of PRAYERS) if (d + p !== '6ISHA') await record(child, addDays(cycle.startDate, d), p);
    assert.equal((await child.api.get(`${at()}/milestones`)).data.length, 0);
    await record(child, addDays(cycle.startDate, 6), 'ISHA');
    await Promise.all([child.api.get(`${at()}/milestones`), child.api.get(`${at()}/milestones`)]);
    const shown = (await child.api.get(`${at()}/milestones`)).data;
    assert.deepEqual(shown.map((m) => m.runLength), [7]);
    await child.api.post(`${at()}/milestones/seen`);
    assert.equal((await child.api.get(`${at()}/milestones`)).data.length, 0);
    assert.equal(await Milestone.countDocuments(), 1);
  });
});

describe('cycles', () => {
  test('the Admin sets a start date; the end is day 40', async () => {
    await Series.deleteMany({}); await Cycle.deleteMany({});
    const { data } = expect(await admin.api.post('/admin/series', { name: 'Fazar', startDate: addDays(today(), 3) }), 200);
    assert.equal(diffDays(data.startDate, data.endDate) + 1, 40);
    expect(await admin.api.post('/admin/series', { name: 'Second', startDate: addDays(today(), 3) }), 409);
    expect(await mentor.api.post('/admin/series', { name: 'x', startDate: today() }), 403);
  });
  test('the next cycle starts by itself, once', async () => {
    const now = new Date(Date.parse(`${cycle.endDate}T12:00:00Z`) + 86_400_000);
    await Promise.all([rollCycles(now), rollCycles(now)]);
    await rollCycles(now);
    const all = await Cycle.find().sort({ number: 1 });
    assert.equal(all.length, 2);
    assert.equal(all[1].startDate, addDays(cycle.endDate, 1));
  });
  test('pausing leaves the active cycle alone and only stops the next', async () => {
    expect(await admin.api.post('/admin/series/pause'), 200);
    expect(await submit(mentor), 200);
    await rollCycles(new Date(Date.parse(`${cycle.endDate}T12:00:00Z`) + 86_400_000));
    assert.equal(await Cycle.countDocuments(), 1);
    expect(await admin.api.post('/admin/series/resume'), 200);
    expect(await admin.api.post('/admin/series/resume'), 409);
  });
  test('resuming after the end needs a new start date', async () => {
    await Cycle.deleteMany({});
    await makeCycle(50);
    await Series.updateMany({}, { pauseNext: true });
    expect(await admin.api.post('/admin/series/resume'), 422);
    expect(await admin.api.post('/admin/series/resume', { startDate: today() }), 200);
    assert.equal(await Cycle.countDocuments(), 2);
  });
});

describe('ranking and results', () => {
  const end = async () => {
    const startDate = addDays(today(), -60);
    await Cycle.updateOne({ _id: cycle._id }, { startDate, endDate: cycleEnd(startDate), awards: [{ rank: 1, title: 'সোনা' }] });
    cycle = await Cycle.findById(cycle._id);
  };
  const ranking = async () => (await admin.api.get(`/admin/cycles/${cycle.id}/ranking`)).data;

  test('ties share a rank and an award; pending, home and Qaza do not count', async () => {
    const [b, c] = [await makeParticipant(w.url, mentor, cycle), await makeParticipant(w.url, mentor, cycle)];
    await Cycle.updateOne({ _id: cycle._id }, { awards: [{ rank: 1, title: 'সোনা' }] });
    await submit(mentor); await submit(mentor, {}, b);
    await submit(c, {}, c);
    await submit(mentor, { prayer: 'ASR', location: 'HOME', congregation: false }, c);
    await mentor.api.post(`${at(c)}/attendance`, qazaEntry({ prayer: 'ISHA' }));
    const list = await ranking();
    assert.deepEqual(list.map((r) => [r.rank, r.award]), [[1, 'সোনা'], [1, 'সোনা'], [2, null]]);
  });
  test('dashboards show everyone tied, and no figures', async () => {
    const b = await makeParticipant(w.url, mentor, cycle);
    await makeParticipant(w.url, mentor, cycle);
    await submit(mentor); await submit(mentor, {}, b);
    const top = expect(await child.api.get(`/cycles/${cycle.id}/top`), 200).data;
    assert.deepEqual(top.map((t) => Object.keys(t).sort()), [['label', 'mine', 'rank'], ['label', 'mine', 'rank']]);
    expect(await child.api.get(`/admin/cycles/${cycle.id}/ranking`), 403);
  });
  test('Admin has no way to set a rank', async () => {
    for (const [method, path] of [['PUT', 'ranking'], ['POST', 'ranking'], ['PATCH', 'ranking'], ['POST', 'winners']]) {
      expect(await admin.api.call(method, `/admin/cycles/${cycle.id}/${path}`, { rank: 1 }), 404);
    }
    const { id } = await record(child, today(), 'FAJR');
    expect(await admin.api.post(`/admin/records/${id}/correct`, { action: 'VOID', reason: 'Testing', rank: 1 }), 400);
  });
  test('a correction keeps the original, is audited, and changes the ranking', async () => {
    await submit(mentor);
    const rec = await PrayerRecord.findOne();
    const path = `/admin/records/${rec.id}/correct`;
    expect(await mentor.api.post(path, { action: 'VOID', reason: 'Not there' }), 403);
    expect(await admin.api.post(path, { action: 'VOID' }), 400);
    expect(await admin.api.post(path, { action: 'VOID', reason: 'Not there' }), 200);
    const saved = await PrayerRecord.findById(rec.id);
    assert.deepEqual([saved.verification, saved.history[0].verification], ['VOIDED', 'VERIFIED']);
    assert.ok(await AttendanceRequest.exists({ _id: rec.requestId, status: 'ACCEPTED' }));
    assert.ok(await AuditLog.exists({ action: 'RECORD_CORRECTED', reason: 'Not there' }));
    assert.equal((await ranking())[0].onTimeMosqueCount, 0);
    expect(await submit(mentor), 200);
  });
  test('finalizing is refused before the end, or with anything pending', async () => {
    const path = `/admin/cycles/${cycle.id}/finalize`;
    expect(await admin.api.post(path), 422, 'CYCLE_NOT_ENDED');
    await end();
    const rec = await record(child, cycle.startDate, 'FAJR');
    const { id } = expect(await admin.api.post(`/admin/records/${rec.id}/flag`, { reason: 'Looks odd' }), 200).data;
    expect(await admin.api.post(path), 409, 'ITEMS_PENDING');
    assert.equal((await Cycle.findById(cycle.id)).finalizedAt, undefined);
    assert.equal((await Review.find()).length, 1);
    expect(await admin.api.post(`/admin/reviews/${id}/decide`, { outcome: 'UPHELD', reason: 'Mentor confirmed' }), 200);
    expect(await admin.api.post(path), 200);
    expect(await admin.api.post(path), 409, 'ALREADY_FINALIZED');
  });
  test('final results are locked and can be exported', async () => {
    await end();
    const rec = await record(child, cycle.startDate, 'FAJR');
    expect(await admin.api.get(`/admin/cycles/${cycle.id}/results.csv`), 409);
    await admin.api.post(`/admin/cycles/${cycle.id}/finalize`);
    expect(await submit(mentor, { date: cycle.startDate, prayer: 'ASR' }), 422, 'CYCLE_CLOSED');
    expect(await admin.api.post(`/admin/records/${rec.id}/correct`, { action: 'VOID', reason: 'Too late' }), 422);
    const csv = expect(await admin.api.get(`/admin/cycles/${cycle.id}/results.csv`), 200);
    assert.match(csv.text, /সোনা/);
    assert.ok(await AuditLog.exists({ action: 'RESULTS_EXPORTED' }));
  });
  test('an entry made during finalizing is either counted or refused', async () => {
    await end();
    const [saved] = await Promise.all([submit(mentor, { date: cycle.startDate }), admin.api.post(`/admin/cycles/${cycle.id}/finalize`)]);
    assert.equal((await ranking())[0].onTimeMosqueCount, saved.status === 200 ? 1 : 0);
  });
  test('spreadsheet formulas in names are made harmless', () =>
    assert.match(privateCsv([{ rank: 1, code: 'x', displayName: '=HYPERLINK("x")' }]), /"'=HYPERLINK/));
});

describe('deletion', () => {
  const open = async () => (await admin.api.post(`/admin/participants/${child.participant.id}/deletion`)).data.id;
  const run = (id, data = {}) => admin.api.post(`/admin/deletions/${id}/execute`, { phrase: 'DELETE', reason: 'Asked to leave', ...data });
  test('needs both confirmations, the exact phrase and a reason', async () => {
    const id = await open();
    expect(await run(id), 409);
    expect(await admin.api.post(`/admin/deletions/${id}/acknowledge`), 200);
    expect(await run(id, { phrase: 'delete' }), 422, 'WRONG_PHRASE');
    expect(await run(id, { reason: '' }), 400);
    await submit(mentor);
    expect(await run(id), 200);
    expect(await child.api.get('/cycles'), 401);
    expect(await submit(mentor, { prayer: 'ASR' }), 404);
    assert.equal(await PrayerRecord.countDocuments(), 1);
    assert.equal((await admin.api.get(`/admin/cycles/${cycle.id}/ranking`)).data[0].onTimeMosqueCount, 1);
    assert.deepEqual((await AuditLog.find({ action: 'DELETION_EXECUTED' })).map((a) => a.outcome).sort(), ['OK', 'REFUSED', 'REFUSED']);
    expect(await admin.api.post(`/admin/participants/${child.participant.id}/restore`, { reason: 'Came back' }), 200);
  });
  test('only an Admin, and only the one who started it', async () => {
    expect(await mentor.api.post(`/admin/participants/${child.participant.id}/deletion`), 403);
    const id = await open();
    const second = await makeUser(w.url, 'ADMIN');
    expect(await second.api.post(`/admin/deletions/${id}/acknowledge`), 409);
  });
  test('a change since the preview stops it', async () => {
    const id = await open();
    await admin.api.post(`/admin/deletions/${id}/acknowledge`);
    await Participant.updateOne({ _id: child.participant._id }, { displayName: 'Changed' });
    expect(await run(id), 409, 'CHANGED_SINCE_PREVIEW');
  });
});

test('the audit log holds no names, emails or passwords', async () => {
  await admin.api.post('/admin/mentors', { email: 'secret@example.com', name: 'SecretName' });
  for (let i = 0; i < 5; i += 1) await new Client(w.url).childSignIn(child.user.username, 'SecretPass');
  assert.ok(await AuditLog.exists({ action: 'SIGN_IN_LOCKED' }));
  const log = JSON.stringify(expect(await admin.api.get('/admin/audit'), 200).data);
  assert.doesNotMatch(log, /secret/i);
  expect(await mentor.api.get('/admin/audit'), 403);
});

test('Bangla text survives a round trip', async () => {
  const name = 'মুহাম্মাদ ক্ষিপ্ত শ্রদ্ধা';
  const born = `${Number(cycle.startDate.slice(0, 4)) - 10}-01-01`;
  const { data } = await mentor.api.post('/participants', { displayName: name, birthDate: born, cycleId: cycle.id });
  assert.equal((await mentor.api.get(`/enrollments/${data.enrollmentId}/progress`)).data.person.displayName, name.normalize('NFC'));
});
