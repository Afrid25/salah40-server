import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { AttendanceRequest, AuditLog, PrayerRecord } from '../src/models/index.js';
import { PRAYERS } from '../src/domain/rules.js';
import { addDays } from '../src/domain/dates.js';
import { isOpen, prayerTimes, startOf, TOLERANCE_MS } from '../src/domain/prayerTimes.js';
import { submit } from '../src/services/attendance.js';
import { loadConfig } from '../src/config.js';
import { AUTH_ENV, Client, entry, makeCycle, makeParticipant, makeUser, qazaEntry, startWorld, today } from './helpers.js';

const MOSQUE = { lat: 22.4968957, lng: 92.1989695 };
const ZONE = 'Asia/Dhaka';
/** An instant on the clock in Dhaka, which keeps UTC+6 all year. */
const dhaka = (date, time) => new Date(`${date}T${time}:00+06:00`);

let w;
let admin;
let mentor;
let child;
before(async () => { w = await startWorld(); });
after(() => w.stop());
beforeEach(async () => {
  await w.reset();
  admin = await makeUser(w.url, 'ADMIN');
  mentor = await makeUser(w.url, 'MENTOR');
  child = await makeParticipant(w.url, mentor, await makeCycle(5));
});
const useMosque = async () => assert.equal((await admin.api.put('/admin/prayer-location', MOSQUE)).status, 200);
const record = (input, now) => submit(mentor.user, child.enrollment, input, w.config, now);
const refusal = async (work) => {
  try {
    await work;
  } catch (error) {
    return error;
  }
  assert.fail('was not refused');
};

describe('prayer start times', () => {
  test('are worked out by the Karachi method, Hanafi Asr, on the Dhaka clock', () => {
    const { at, ...times } = prayerTimes('2026-12-13', MOSQUE, ZONE);
    assert.deepEqual(times, { fajr: '05:02', sunrise: '06:22', dhuhr: '11:46', asr: '15:33', maghrib: '17:09', isha: '18:28' });
    assert.equal(at.fajr.toISOString(), '2026-12-12T23:02:00.000Z');
    assert.equal(prayerTimes('2026-12-13', MOSQUE, ZONE), prayerTimes('2026-12-13', MOSQUE, ZONE), 'kept for the day');
  });

  test('a slot opens at its start, less two minutes; earlier days are open and later days are not', () => {
    const date = '2026-12-13';
    const asr = startOf(date, 'ASR', MOSQUE, ZONE).at.getTime();
    const open = (now, d = date) => isOpen({ date: d, prayer: 'ASR', today: date, now: new Date(now), location: MOSQUE, timeZone: ZONE });
    assert.equal(open(asr - TOLERANCE_MS - 1), false);
    assert.equal(open(asr - TOLERANCE_MS), true);
    assert.equal(open(asr), true);
    assert.equal(open(dhaka(date, '00:01'), '2026-12-12'), true, 'yesterday, even before today\'s Fajr');
    assert.equal(open(dhaka(date, '23:59'), '2026-12-14'), false, 'tomorrow, even late tonight');
  });
});

describe('the server refuses a prayer that has not started', () => {
  test('a mentor, a child, a late entry and a Qaza are all held to it, even past the website', async () => {
    await useMosque();
    const date = today();
    const fajr = startOf(date, 'FAJR', MOSQUE, ZONE);
    const early = await refusal(record(entry({ date, prayer: 'FAJR' }), dhaka(date, '00:30')));
    assert.deepEqual([early.status, early.code, early.details], [422, 'PRAYER_NOT_STARTED', { date, prayer: 'FAJR', startsAt: fajr.time, startsAtIso: fajr.at.toISOString() }]);
    assert.equal((await refusal(submit(child.user, child.enrollment, entry({ date, prayer: 'ISHA' }), w.config, dhaka(date, '12:00')))).code, 'PRAYER_NOT_STARTED');
    assert.equal((await refusal(record(qazaEntry({ date, prayer: 'MAGHRIB' }), dhaka(date, '12:00')))).code, 'PRAYER_NOT_STARTED');
    assert.equal((await record(entry({ date: addDays(date, -1), prayer: 'ISHA' }), dhaka(date, '00:30'))).late, true, 'yesterday\'s Isha is open after midnight');
    assert.equal((await record(entry({ date, prayer: 'FAJR' }), new Date(fajr.at.getTime() - TOLERANCE_MS))).status, 'ACCEPTED');

    const res = await mentor.api.post(`/enrollments/${child.enrollment._id}/attendance`, entry({ date: addDays(date, 1) }));
    assert.deepEqual([res.status, res.code, res.details.prayer], [422, 'PRAYER_NOT_STARTED', 'FAJR']);
    assert.match(res.details.startsAt, /^\d\d:\d\d$/);
    assert.equal(await AttendanceRequest.countDocuments(), 2);
  });

  test('just before midnight in Dhaka the next day is locked; just after, it is today', async () => {
    await useMosque();
    const date = today();
    const tomorrow = addDays(date, 1);
    assert.equal((await refusal(record(entry({ date: tomorrow, prayer: 'FAJR' }), dhaka(date, '23:59')))).code, 'PRAYER_NOT_STARTED');
    const nextMorning = startOf(tomorrow, 'FAJR', MOSQUE, ZONE).at;
    assert.equal((await refusal(record(entry({ date: tomorrow, prayer: 'FAJR' }), dhaka(tomorrow, '00:00')))).details.startsAt, prayerTimes(tomorrow, MOSQUE, ZONE).fajr);
    assert.ok(nextMorning > dhaka(tomorrow, '00:00'));
  });

  test('without a location (never in production) nothing is locked, and production will not start without one', async () => {
    assert.equal((await record(entry({ prayer: 'ISHA' }), dhaka(today(), '00:30'))).status, 'ACCEPTED');
    const production = { NODE_ENV: 'production', MONGODB_URI: 'mongodb://x', APP_ORIGIN: 'https://a.example', ...AUTH_ENV, ADMIN_EMAILS: 'a@example.com', SMTP_URL: 'smtps://a:b@c.example:465', MAIL_FROM: 'A <a@example.com>', CRON_SECRET: 'c'.repeat(32), PROXY_SECRET: 'p'.repeat(32) };
    assert.throws(() => loadConfig(production), /PRAYER_LAT: is required in production[\s\S]*PRAYER_LNG/);
    assert.equal(loadConfig({ ...production, PRAYER_LAT: '22.5', PRAYER_LNG: '92.2' }).PRAYER_LAT, 22.5);
  });
});

describe('prayer times to read and set', () => {
  test('anyone signed in reads a day\'s times; a visitor and a bad date are refused', async () => {
    assert.equal((await child.api.get('/prayer-times?date=2026-12-13')).code, 'PRAYER_LOCATION_MISSING');
    await useMosque();
    const res = await child.api.get('/prayer-times?date=2026-12-13');
    assert.deepEqual([res.data.fajr, res.data.isha, res.data.timeZone], ['05:02', '18:28', ZONE]);
    assert.equal(res.data.at.asr, '2026-12-13T09:33:00.000Z');
    assert.equal((await mentor.api.get('/prayer-times')).data.date, today());
    assert.equal((await child.api.get('/prayer-times?date=13-12-2026')).code, 'INVALID_INPUT');
    assert.equal((await new Client(w.url).get('/prayer-times')).status, 401);
  });

  test('only the Admin changes the location, within range, and it is audited', async () => {
    const env = await w.with({ PRAYER_LAT: 23.8, PRAYER_LNG: 90.4 });
    const fromEnv = await (await makeUser(env, 'ADMIN')).api.get('/admin/prayer-location');
    assert.deepEqual(fromEnv.data.location, { lat: 23.8, lng: 90.4, source: 'ENV' });
    assert.match(fromEnv.data.times.fajr, /^\d\d:\d\d$/);
    assert.equal((await mentor.api.put('/admin/prayer-location', MOSQUE)).status, 403);
    assert.equal((await admin.api.put('/admin/prayer-location', { lat: 91, lng: 0 })).code, 'INVALID_INPUT');
    await useMosque();
    assert.deepEqual((await admin.api.get('/admin/prayer-location')).data.location, { ...MOSQUE, source: 'ADMIN' });
    const log = await AuditLog.findOne({ action: 'PRAYER_LOCATION_CHANGED' }).lean();
    assert.deepEqual(log.details, { from: null, to: MOSQUE });
  });
});

describe('a mentor records attendance', () => {
  test('each prayer counts at once as verified; the same tap twice saves once; a taken slot says so', async () => {
    const url = `/enrollments/${child.enrollment._id}/attendance`;
    const day = addDays(today(), -1);
    for (const prayer of PRAYERS) {
      const res = await mentor.api.post(url, entry({ date: day, prayer, location: prayer === 'ASR' ? 'HOME' : 'MOSQUE', congregation: !['DHUHR', 'ASR'].includes(prayer) }));
      assert.deepEqual([res.status, res.code, res.data?.status], [200, undefined, "ACCEPTED"], prayer);
    }
    assert.equal(await PrayerRecord.countDocuments({ verification: 'VERIFIED', date: day }), PRAYERS.length);
    assert.equal((await mentor.api.get(`/enrollments/${child.enrollment._id}/progress`)).data.counts.total, PRAYERS.length);

    const again = entry({ prayer: 'FAJR' });
    const [first, second] = [await mentor.api.post(url, again), await mentor.api.post(url, again)];
    assert.equal(first.data.id, second.data.id);
    assert.equal((await mentor.api.post(url, entry({ prayer: 'FAJR' }))).code, 'SLOT_TAKEN');
    assert.equal(await AttendanceRequest.countDocuments({ date: today() }), 1);
  });

  test('a child\'s own report waits for the mentor', async () => {
    const res = await child.api.post(`/enrollments/${child.enrollment._id}/attendance`, entry({ prayer: 'FAJR', date: addDays(today(), -1) }));
    assert.equal(res.data.status, 'PENDING');
    assert.equal(await PrayerRecord.countDocuments(), 0);
  });

  test('a child without guardian consent cannot be recorded, and their page says why', async () => {
    const { enrollment } = await makeParticipant(w.url, mentor, await makeCycle(3), { consentStatus: 'NONE' });
    assert.equal((await mentor.api.get(`/enrollments/${enrollment._id}/progress`)).data.person.consentStatus, 'NONE');
    assert.equal((await mentor.api.post(`/enrollments/${enrollment._id}/attendance`, entry())).code, 'CONSENT_REQUIRED');
  });
});
