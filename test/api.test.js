import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { AttendanceRequest, AuditLog, Cycle, Enrollment, Milestone, OneTimeCode, Participant, PersonalPrayer, PrayerRecord, QazaRecord, Review, Series, User } from '../src/models/index.js';
import { PRAYERS } from '../src/domain/rules.js';
import { addDays, cycleEnd, diffDays } from '../src/domain/dates.js';
import { rollCycles } from '../src/services/cycles.js';
import { privateCsv } from '../src/services/results.js';
import { loadConfig } from '../src/config.js';
import { AUTH_ENV, Client, entry, makeCycle, makeParticipant, makeUser, PASSWORD, qazaEntry, signIn, startWorld, today, totpCode } from './helpers.js';

let w; let admin; let mentor; let other; let cycle; let child;
before(async () => { w = await startWorld(); });
after(() => w.stop());
beforeEach(async () => {
  await w.reset();
  admin = await makeUser(w.url, 'ADMIN', { totpEnabled: true });
  mentor = await makeUser(w.url, 'MENTOR', { totpEnabled: true });
  other = await makeUser(w.url, 'MENTOR', { totpEnabled: true });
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
const CONSENT = { status: 'GRANTED', method: 'PAPER_FORM', consentDate: today(), verified: true };
const consent = (id, data = CONSENT) => admin.api.post(`/admin/participants/${id}/consent`, data);
const record = (c, date, prayer, extra = {}) => PrayerRecord.create({
  enrollmentId: c.enrollment._id, date, prayer, kind: 'ON_TIME', location: 'MOSQUE', congregation: true, verification: 'VERIFIED',
  source: 'MENTOR', submittedBy: mentor.user._id, verifiedBy: mentor.user._id, submittedOn: date, late: false, ...extra,
});

describe('configuration', () => {
  const good = { MONGODB_URI: 'x', APP_ORIGIN: 'https://a.example', ENCRYPTION_KEY: 'ab'.repeat(32), ...AUTH_ENV };
  test('risky features are off by default', () => {
    const c = loadConfig(good);
    assert.deepEqual([c.MINOR_REGISTRATION_ENABLED, c.TRACKER_REGISTRATION_ENABLED], [false, false]);
  });
  test('production needs email and https', () => {
    assert.throws(() => loadConfig({ ...good, NODE_ENV: 'production' }), /SMTP_URL/);
    assert.throws(() => loadConfig({ ...good, NODE_ENV: 'production', SMTP_URL: 'smtp://x', APP_ORIGIN: 'http://a.example' }), /https/);
  });
});

describe('sign-in and security', () => {
  test('sign-in works, with an HTTP-only strict cookie', async () => {
    const res = expect(await new Client(w.url).post('/legacy-auth/login', { accountType: 'USER', loginId: child.user.loginId, password: PASSWORD }), 200);
    assert.match(res.cookie, /HttpOnly/);
    assert.match(res.cookie, /SameSite=Strict/);
  });
  test('the same error for unknown users and wrong passwords', async () => {
    const c = new Client(w.url);
    expect(await c.post('/legacy-auth/login', { accountType: 'USER', loginId: 'nobody@example.com', password: 'x' }), 401, 'SIGN_IN_FAILED');
    expect(await c.post('/legacy-auth/login', { accountType: 'USER', loginId: child.user.loginId, password: 'x' }), 401, 'SIGN_IN_FAILED');
  });
  test('five failures lock the account', async () => {
    const c = new Client(w.url);
    for (let i = 0; i < 5; i += 1) await c.post('/legacy-auth/login', { accountType: 'USER', loginId: child.user.loginId, password: 'x' });
    expect(await c.post('/legacy-auth/login', { accountType: 'USER', loginId: child.user.loginId, password: PASSWORD }), 401);
  });
  test('changes without the CSRF token are refused', async () => {
    expect(await new Client(w.url, child.api.token).post(`${at()}/attendance`, entry()), 403, 'CSRF');
  });
  test('login is rate limited', async () => {
    const c = new Client(await w.with({ AUTH_RATE_LIMIT: 3 }));
    for (let i = 0; i < 3; i += 1) await c.post('/legacy-auth/login', { accountType: 'USER', loginId: 'a', password: 'b' });
    expect(await c.post('/legacy-auth/login', { accountType: 'USER', loginId: 'a', password: 'b' }), 429);
  });
  test('query operators in input are refused', async () => {
    expect(await new Client(w.url).post('/legacy-auth/login', { accountType: 'USER', loginId: { $ne: null }, password: 'x' }), 400);
  });
  test('staff cannot act before the second factor; children need none', async () => {
    const half = await signIn(w.url, admin.user, false);
    expect(await half.get('/admin/mentors'), 403, 'MFA_REQUIRED');
    expect(await half.post('/legacy-auth/mfa/setup'), 403);
    expect(await (await signIn(w.url, child.user, false)).get('/cycles'), 200);
  });
  test('setting up the second factor; each code works once', async () => {
    const fresh = await makeUser(w.url, 'MENTOR');
    const c = await signIn(w.url, fresh.user, false);
    const { secret } = expect(await c.post('/legacy-auth/mfa/setup'), 200).data;
    const code = totpCode(secret);
    const old = c.token;
    const { recoveryCodes } = expect(await c.post('/legacy-auth/mfa/enable', { code }), 200).data;
    expect(await c.get('/cycles'), 200);
    expect(await new Client(w.url, old).get('/cycles'), 401);
    const again = await signIn(w.url, fresh.user, false);
    expect(await again.post('/legacy-auth/mfa/verify', { code }), 401, 'INVALID_CODE');
    expect(await again.post('/legacy-auth/mfa/verify', { code: recoveryCodes[0] }), 200);
    const third = await signIn(w.url, fresh.user, false);
    expect(await third.post('/legacy-auth/mfa/verify', { code: recoveryCodes[0] }), 401);
    const saved = await User.findById(fresh.user._id);
    assert.ok(!saved.totpSecret.includes(secret) && !saved.recoveryHashes.includes(recoveryCodes[1]));
  });
  test('signing out ends the session', async () => {
    const { token } = child.api;
    expect(await child.api.post('/legacy-auth/logout'), 200);
    expect(await new Client(w.url, token).get('/cycles'), 401);
  });
});

describe('mentor authorization', () => {
  const invite = async () => {
    expect(await admin.api.post('/admin/mentors', { email: 'New@Example.com', name: 'New' }), 200);
    return w.mail.at(-1).text.match(/#(\S+)/)[1];
  };
  test('login works only after email verification, and the link works once', async () => {
    const token = await invite();
    const c = new Client(w.url);
    expect(await c.post('/legacy-auth/login', { accountType: 'MENTOR', loginId: 'new@example.com', password: PASSWORD }), 401);
    expect(await c.post('/legacy-auth/accept-invite', { token: 'x'.repeat(43), password: PASSWORD }), 401);
    const me = expect(await c.post('/legacy-auth/accept-invite', { token, password: PASSWORD }), 200).data;
    assert.deepEqual([me.role, me.mfa], ['MENTOR', 'SETUP']);
    expect(await new Client(w.url).post('/legacy-auth/accept-invite', { token, password: PASSWORD }), 401);
    assert.ok((await User.findOne({ loginId: 'new@example.com' })).emailVerifiedAt);
  });
  test('an expired link fails', async () => {
    const token = await invite();
    await OneTimeCode.updateMany({}, { expiresAt: new Date(0) });
    expect(await new Client(w.url).post('/legacy-auth/accept-invite', { token, password: PASSWORD }), 401);
  });
  test('nobody else can authorize a mentor', async () => {
    for (const p of [mentor, child]) expect(await p.api.post('/admin/mentors', { email: 'x@example.com', name: 'X' }), 403);
    expect(await new Client(w.url).post('/admin/mentors', { email: 'x@example.com', name: 'X' }), 401);
    assert.ok(await AuditLog.exists({ action: 'ACCESS_REFUSED' }));
  });
  test('an email cannot be authorized twice', async () => {
    await invite();
    expect(await admin.api.post('/admin/mentors', { email: 'new@example.com', name: 'Again' }), 409);
  });
  test('suspending ends access at once, including a pending invitation', async () => {
    expect(await admin.api.post(`/admin/mentors/${mentor.user.id}/suspend`, { suspended: true }), 200);
    expect(await mentor.api.get('/cycles'), 401);
    const token = await invite();
    const invited = await User.findOne({ loginId: 'new@example.com' });
    await admin.api.post(`/admin/mentors/${invited.id}/suspend`, { suspended: true });
    expect(await new Client(w.url).post('/legacy-auth/accept-invite', { token, password: PASSWORD }), 401);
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
    const c = new Client(await w.with({ MINOR_REGISTRATION_ENABLED: false }), mentor.api.token, mentor.api.csrf);
    expect(await c.post('/participants', { displayName: 'A', birthDate: born(10), cycleId: cycle.id }), 422, 'MINOR_REGISTRATION_DISABLED');
  });
  test('Admin is warned of a duplicate; a mentor learns nothing', async () => {
    await create(mentor, born(10));
    expect(await create(admin, born(10), { mentorId: mentor.user.id }), 409, 'POSSIBLE_DUPLICATE');
    expect(await create(other, born(10)), 200);
    assert.ok(await AuditLog.exists({ action: 'POSSIBLE_DUPLICATE' }));
  });

  test('activation keeps the same profile and history', async () => {
    const { data } = await create(mentor, born(10));
    await consent(data.id);
    await mentor.api.post(`/enrollments/${data.enrollmentId}/attendance`, entry());
    expect(await mentor.api.post(`/admin/participants/${data.id}/code`), 403);
    const { code } = expect(await admin.api.post(`/admin/participants/${data.id}/code`), 200).data;
    const c = new Client(w.url);
    expect(await c.post('/legacy-auth/activate', { participantCode: data.code, code, password: PASSWORD }), 200);
    expect(await new Client(w.url).post('/legacy-auth/activate', { participantCode: data.code, code, password: PASSWORD }), 401);
    const list = (await c.get('/enrollments')).data;
    assert.deepEqual(list.map((e) => e._id), [data.enrollmentId]);
    assert.equal((await c.get(`/enrollments/${data.enrollmentId}/progress`)).data.counts.total, 1);
    assert.equal(await Participant.countDocuments({ code: data.code }), 1);
    const reset = (await admin.api.post(`/admin/participants/${data.id}/code`)).data.code;
    expect(await new Client(w.url).post('/legacy-auth/activate', { participantCode: data.code, code: reset, password: 'another pass' }), 200);
    assert.equal(await User.countDocuments({ participantId: data.id }), 1);
    expect(await c.get('/cycles'), 401);
  });
  test('activation stops after five wrong guesses', async () => {
    const { data } = await create(mentor, born(10));
    await consent(data.id);
    const { code } = (await admin.api.post(`/admin/participants/${data.id}/code`)).data;
    const c = new Client(w.url);
    for (let i = 0; i < 5; i += 1) await c.post('/legacy-auth/activate', { participantCode: data.code, code: 'WRONGCODE', password: PASSWORD });
    expect(await c.post('/legacy-auth/activate', { participantCode: data.code, code, password: PASSWORD }), 401);
  });

  test('personal trackers are separate from the campaign', async () => {
    const c = new Client(w.url);
    const me = expect(await c.post('/legacy-auth/register-tracker', { email: 't@example.com', name: 'T', birthDate: addDays(today(), -365 * 17), password: PASSWORD }), 200).data;
    assert.equal(me.mfa, 'DONE');
    expect(await c.put('/tracker/prayers', { date: today(), prayer: 'FAJR', location: 'MOSQUE', congregation: true }), 200);
    expect(await c.put('/tracker/prayers', { date: today(), prayer: 'FAJR', location: 'HOME', congregation: false }), 200);
    expect(await c.put('/tracker/prayers', { date: today(), prayer: 'ASR', location: 'HOME', congregation: true }), 400);
    assert.deepEqual((await c.get('/tracker/prayers')).data.counts, { mosque: 0, home: 1, total: 1 });
    for (const path of ['/cycles', '/enrollments', `/cycles/${cycle.id}/top`]) expect(await c.get(path), 403);
    assert.equal(await PersonalPrayer.countDocuments(), 1);
    assert.equal(await PrayerRecord.countDocuments(), 0);
  });
  test('adult trackers need a second factor; children cannot register as one', async () => {
    const reg = (years) => new Client(w.url).post('/legacy-auth/register-tracker', { email: `a${years}@example.com`, name: 'A', birthDate: addDays(today(), -366 * years), password: PASSWORD });
    assert.equal(expect(await reg(30), 200).data.mfa, 'SETUP');
    expect(await reg(12), 422, 'NOT_ELIGIBLE');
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
  test('mentors cannot review their own or unassigned submissions', async () => {
    const { id } = (await submit(child)).data;
    expect(await other.api.post(`/requests/${id}/review`, { decision: 'ACCEPTED' }), 404);
    await AttendanceRequest.updateOne({ _id: id }, { submittedBy: mentor.user._id });
    expect(await mentor.api.post(`/requests/${id}/review`, { decision: 'ACCEPTED' }), 403, 'OWN_SUBMISSION');
    for (const p of [admin, child]) expect(await p.api.post(`/requests/${id}/review`, { decision: 'ACCEPTED' }), 403);
  });
  test('others look as if they do not exist', async () => {
    const stranger = await makeParticipant(w.url, other, cycle);
    for (const p of [mentor, child]) {
      for (const path of ['progress', 'qaza', `attendance?from=${today()}&to=${today()}`]) expect(await p.api.get(`${at(stranger)}/${path}`), 404);
      expect(await submit(p, {}, stranger), 404);
    }
    assert.equal((await mentor.api.get('/enrollments')).data.length, 1);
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
  test('awards are fixed once a cycle starts', async () => {
    const awards = [{ rank: 1, title: 'Prize' }];
    expect(await admin.api.put(`/admin/cycles/${cycle.id}/awards`, { awards }), 422, 'CYCLE_STARTED');
    const next = await makeCycle(-3);
    expect(await admin.api.put(`/admin/cycles/${next.id}/awards`, { awards }), 200);
    expect(await admin.api.put(`/admin/cycles/${next.id}/awards`, { awards: [...awards, ...awards] }), 400);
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
    const second = await makeUser(w.url, 'ADMIN', { totpEnabled: true });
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
  await new Client(w.url).post('/legacy-auth/login', { accountType: 'USER', loginId: child.user.loginId, password: 'SecretPass' });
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
