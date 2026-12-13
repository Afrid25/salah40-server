// Running on a host that may stop between requests: time, the daily job, the proxy and wiping test data.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, beforeEach, describe, test } from 'node:test';
import mongoose from 'mongoose';
import { Account, AttendanceRequest, AuditLog, Cycle, Enrollment, Participant, RankingSnapshot, Session, User } from '../src/models/index.js';
import { loadConfig } from '../src/config.js';
import { buildIndexes } from '../src/db.js';
import { addDays, cycleEnd, todayIn } from '../src/domain/dates.js';
import { catchUp } from '../src/services/daily.js';
import { submit } from '../src/services/attendance.js';
import { refusal, resetData } from '../src/services/reset.js';
import { AUTH_ENV, Client, entry, makeCycle, makeParticipant, makeUser, startWorld, today } from './helpers.js';

const CRON_SECRET = 'cron-secret-'.repeat(4);
const PROXY_SECRET = 'proxy-secret-'.repeat(4);
const DHAKA = 'Asia/Dhaka';
let w; let admin; let mentor; let cycle; let child;
before(async () => { w = await startWorld({ CRON_SECRET }); });
after(() => w.stop());
beforeEach(async () => {
  await w.reset();
  admin = await makeUser(w.url, 'ADMIN');
  mentor = await makeUser(w.url, 'MENTOR');
  cycle = await makeCycle(0);
  child = await makeParticipant(w.url, mentor, cycle);
});

/** Noon in Dhaka on a day of the cycle; its first day is 1. */
const onDay = (n) => new Date(`${addDays(cycle.startDate, n - 1)}T06:00:00Z`);
const isFinal = async () => Boolean((await Cycle.findById(cycle.id)).finalizedAt);
const cron = (headers = { 'x-cron-secret': CRON_SECRET }, method = 'POST', url = w.url) => fetch(`${url}/cron/daily`, { method, headers });
const endFortyDays = async () => {
  const startDate = addDays(today(), -41);
  await Cycle.updateOne({ _id: cycle._id }, { startDate, endDate: cycleEnd(startDate) });
};

describe('what time does', () => {
  test('the next cycle begins on day 41 and results become final on day 42', async () => {
    await catchUp(w.config, onDay(40));
    assert.equal(await Cycle.countDocuments(), 1);
    await catchUp(w.config, onDay(41));
    assert.equal(await Cycle.countDocuments(), 2);
    assert.equal(await isFinal(), false); // the last day's Qaza may still be completed
    await catchUp(w.config, onDay(42));
    assert.equal(await isFinal(), true);
    assert.equal((await AuditLog.findOne({ action: 'CYCLE_FINALIZED' })).actorRole, 'SYSTEM');
  });
  test('running it twice, or twice at once, changes nothing more', async () => {
    await Promise.all([catchUp(w.config, onDay(42)), catchUp(w.config, onDay(42))]);
    const all = () => Promise.all([Cycle.find().lean(), RankingSnapshot.find().lean(), AuditLog.countDocuments()]);
    const first = JSON.stringify(await all());
    await catchUp(w.config, onDay(42));
    assert.equal(JSON.stringify(await all()), first);
    assert.deepEqual([await Cycle.countDocuments(), await RankingSnapshot.countDocuments()], [2, 1]);
  });
  test('results wait while something still waits for a person', async () => {
    assert.equal((await child.api.post(`/enrollments/${child.enrollment.id}/attendance`, entry())).status, 200);
    await catchUp(w.config, onDay(45));
    assert.equal(await isFinal(), false);
    assert.equal((await Enrollment.findById(child.enrollment.id)).closedAt, undefined);
    await AttendanceRequest.updateMany({}, { status: 'REJECTED' });
    await catchUp(w.config, onDay(45));
    assert.equal(await isFinal(), true);
  });
  test('opening the app is enough, without the daily job', async () => {
    await endFortyDays();
    const { data } = await child.api.get('/cycles');
    assert.deepEqual(data.cycles.map((c) => [c.number, c.state]), [[2, 'ACTIVE'], [1, 'FINALIZED']]);
  });
});

describe('the daily job', () => {
  test('needs the secret', async () => {
    for (const headers of [{}, { 'x-cron-secret': 'wrong' }, { authorization: 'Bearer ' }, { authorization: 'Bearer undefined' }]) {
      assert.equal((await cron(headers, 'GET')).status, 401);
    }
    const bare = await w.with({ CRON_SECRET: undefined });
    assert.equal((await cron({ 'x-cron-secret': 'undefined' }, 'POST', bare)).status, 401);
  });
  test('runs for Vercel and by hand, twice, safely', async () => {
    await endFortyDays();
    assert.equal((await cron()).status, 200);
    assert.equal((await cron({ authorization: `Bearer ${CRON_SECRET}` }, 'GET')).status, 200);
    assert.deepEqual([await Cycle.countDocuments(), await RankingSnapshot.countDocuments(), await AuditLog.countDocuments({ action: 'CYCLE_FINALIZED' })], [2, 1, 1]);
  });
  test('indexes can be built again', async () => { await buildIndexes(); await buildIndexes(); });
});

describe('the day is always the day in Bangladesh', () => {
  const inZone = async (zone, work) => {
    const old = process.env.TZ;
    process.env.TZ = zone;
    try { return await work(); } finally { if (old === undefined) delete process.env.TZ; else process.env.TZ = old; }
  };
  for (const zone of ['UTC', 'America/Los_Angeles', 'Pacific/Kiritimati']) {
    test(`with the server's clock in ${zone}`, () => inZone(zone, async () => {
      const date = cycle.startDate;
      const [lastSecond, midnight] = [new Date(`${date}T17:59:59Z`), new Date(`${date}T18:00:00Z`)];
      assert.deepEqual([todayIn(DHAKA, lastSecond), todayIn(DHAKA, midnight)], [date, addDays(date, 1)]);
      const save = (prayer, on, now) => submit(mentor.user, child.enrollment, entry({ prayer, date: on }), w.config, now);
      await assert.rejects(save('FAJR', addDays(date, 1), lastSecond), /DATE_NOT_ALLOWED/); // still tomorrow
      assert.equal((await save('FAJR', addDays(date, 1), midnight)).late, false);
      assert.equal((await save('ASR', date, midnight)).late, true); // that day is over
    }));
  }
  test('a made-up time zone stops the start', () => assert.throws(
    () => loadConfig({ ...AUTH_ENV, MONGODB_URI: 'x', APP_ORIGIN: 'http://x.example', TIME_ZONE: 'Dhaka' }), /TIME_ZONE/,
  ));
});

describe('behind the website', () => {
  const ask = (url, headers) => new Client(url).call('GET', '/me', undefined, headers);
  test('only the website may call the API', async () => {
    const url = await w.with({ PROXY_SECRET });
    for (const headers of [{}, { 'x-proxy-secret': 'wrong' }]) assert.equal((await ask(url, headers)).code, 'DIRECT_ACCESS');
    assert.equal((await ask(url, { 'x-proxy-secret': PROXY_SECRET, 'x-client-ip': '203.0.113.5' })).status, 200);
    assert.equal((await fetch(`${url}/health`)).status, 200);
    assert.equal((await cron(undefined, 'POST', url)).status, 200);
  });
  test('each visitor has their own limit', async () => {
    const url = await w.with({ PROXY_SECRET });
    const from = (ip) => new Client(url).call('POST', '/auth/reset-password', { token: 'x', newPassword: 'long enough' }, { 'x-proxy-secret': PROXY_SECRET, 'x-client-ip': ip });
    for (let i = 0; i < 10; i += 1) assert.notEqual((await from('203.0.113.6')).status, 429);
    assert.equal((await from('203.0.113.6')).status, 429);
    assert.notEqual((await from('203.0.113.7')).status, 429);
  });
  test('Google returns to the website, and cookies are for it alone', async () => {
    const origin = 'https://salah40.example';
    const url = await w.with({ APP_ORIGIN: origin });
    const res = await fetch(`${url}/auth/sign-in/social`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'google', callbackURL: '/' }) });
    const cookies = res.headers.getSetCookie();
    assert.equal(new URL((await res.json()).url).searchParams.get('redirect_uri'), `${origin}/api/auth/callback/google`);
    assert.ok(cookies.length > 0);
    for (const c of cookies) {
      for (const part of [/; Secure/, /; HttpOnly/, /SameSite=Lax/]) assert.match(c, part);
      assert.doesNotMatch(c, /Domain=/);
    }
  });
  test('no other site is let in', async () => {
    const res = await fetch(`${w.url}/health`, { headers: { origin: 'https://evil.example' } });
    assert.equal(res.headers.get('access-control-allow-origin'), null);
  });
  test("a huge sign-in is refused, and a broken address is the sender's fault", async () => {
    assert.equal((await new Client(w.url).post('/auth/sign-in/username', { username: 'x'.repeat(60_000), password: 'x' })).status, 413);
    assert.equal((await admin.api.get('/enrollments/%E0%A4%A/progress')).status, 400);
  });
  test('an unexpected error is logged without what caused it', async () => {
    const lines = [];
    const { error: original } = console;
    const { findOne } = Cycle;
    console.error = (line) => lines.push(line);
    Cycle.findOne = () => { throw new Error('secret.child@example.com'); };
    try {
      assert.equal((await admin.api.get(`/admin/cycles/${cycle.id}/ranking`)).status, 500);
    } finally { Cycle.findOne = findOne; console.error = original; }
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).route, '/cycles/:id/ranking');
    assert.doesNotMatch(lines[0], /secret\.child/);
  });
});

test('the Vercel entry answers, and connects only once', async () => {
  const names = ['MONGODB_URI', 'APP_ORIGIN', 'NODE_ENV', ...Object.keys(AUTH_ENV)];
  const old = { ...process.env };
  Object.assign(process.env, Object.fromEntries(names.map((name) => [name, w.config[name]])));
  const { default: handler } = await import('../api/index.js');
  const server = createServer(handler);
  await new Promise((resolve) => { server.listen(0, resolve); });
  try {
    const url = `http://127.0.0.1:${server.address().port}/api`;
    const replies = await Promise.all(Array.from({ length: 5 }, () => fetch(`${url}/health`)));
    assert.deepEqual(replies.map((r) => r.status), [200, 200, 200, 200, 200]);
    assert.equal((await new Client(url, child.api.cookie).get('/me')).data.role, 'PARTICIPANT');
  } finally {
    server.closeAllConnections();
    server.close();
    for (const name of names) if (old[name] === undefined) delete process.env[name]; else process.env[name] = old[name];
  }
});

describe('production settings', () => {
  const env = { NODE_ENV: 'production', MONGODB_URI: 'mongodb://x', APP_ORIGIN: 'https://x.example', ...AUTH_ENV, ADMIN_EMAILS: 'a@example.com', SMTP_URL: 'smtps://x', MAIL_FROM: 'x', CRON_SECRET, PROXY_SECRET, PRAYER_LAT: '22.5', PRAYER_LNG: '92.2' };
  test('all are there', () => assert.doesNotThrow(() => loadConfig(env)));
  for (const name of Object.keys(env).filter((key) => key !== 'NODE_ENV')) {
    test(`it does not start without ${name}`, () => assert.throws(() => loadConfig({ ...env, [name]: '' }), new RegExp(name)));
  }
});

describe('wiping test data', () => {
  const ask = (changes) => refusal({ isProduction: false, understood: false, database: 'salah40_dev', typed: 'salah40_dev', ...changes });
  test('needs the name typed, and more in production', () => {
    assert.equal(ask(), null);
    assert.match(ask({ typed: 'salah40' }), /not the name/);
    assert.match(ask({ isProduction: true }), /--i-understand/);
    assert.match(ask({ database: 'salah40', typed: 'salah40' }), /--i-understand/);
    assert.match(ask({ isProduction: true, understood: true, typed: '' }), /not the name/);
    assert.equal(ask({ isProduction: true, understood: true }), null);
  });
  test('keeps only the Admin, who stays signed in', async () => {
    await Account.create({ userId: admin.user._id, providerId: 'credential', accountId: admin.user.id, password: 'hash' });
    assert.deepEqual(await resetData(), { admins: 1 });
    assert.deepEqual(await Promise.all([User, Account, Session, Participant, Cycle, Enrollment, AuditLog].map((m) => m.countDocuments())), [1, 1, 1, 0, 0, 0, 0]);
    assert.equal((await admin.api.get('/me')).data.role, 'ADMIN');
    assert.equal((await mentor.api.get('/me')).data, null);
  });
  test('stops when it would leave nobody', async () => {
    await User.deleteMany({ role: 'ADMIN' });
    await assert.rejects(resetData(), /no Admin/);
    assert.ok(await mongoose.connection.collection('participants').countDocuments());
  });
});
