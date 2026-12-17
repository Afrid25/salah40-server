// The weekly report: staff read published ones, only the Admin writes, a child is refused.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { WeeklyReport } from '../src/models/index.js';
import { makeCycle, makeParticipant, makeUser, startWorld } from './helpers.js';

let w; let admin; let mentor; let child;
before(async () => { w = await startWorld(); });
after(() => w.stop());
beforeEach(async () => {
  await w.reset();
  admin = await makeUser(w.url, 'ADMIN');
  mentor = await makeUser(w.url, 'MENTOR');
  child = await makeParticipant(w.url, mentor, await makeCycle(5));
});

const report = (extra = {}) => ({ startDate: '2026-12-01', endDate: '2026-12-07', items: [{ name: 'সদস্য', description: '১০০ টাকা' }], status: 'draft', ...extra });
const make = async (extra) => (await admin.api.post('/weekly-reports', report(extra))).data.id;

describe('weekly report access', () => {
  test('the Admin sees drafts; a mentor sees only published ones, newest first', async () => {
    await make({ startDate: '2026-11-01', endDate: '2026-11-07', status: 'published' });
    const draft = await make();
    const live = await make({ status: 'published' });
    assert.equal((await admin.api.get('/weekly-reports')).data.length, 3);
    const seen = (await mentor.api.get('/weekly-reports')).data;
    assert.deepEqual(seen.map((r) => r.startDate), ['2026-12-01', '2026-11-01']);
    assert.equal((await mentor.api.get(`/weekly-reports/${live}`)).status, 200);
    assert.equal((await mentor.api.get(`/weekly-reports/${draft}`)).status, 404);
  });

  test('a mentor cannot write; a child cannot read or write', async () => {
    const id = await make({ status: 'published' });
    assert.equal((await mentor.api.post('/weekly-reports', report())).status, 403);
    assert.equal((await mentor.api.put(`/weekly-reports/${id}`, report())).status, 403);
    assert.equal((await mentor.api.delete(`/weekly-reports/${id}`)).status, 403);
    for (const res of [await child.api.get('/weekly-reports'), await child.api.get(`/weekly-reports/${id}`), await child.api.post('/weekly-reports', report())]) assert.equal(res.status, 403);
    assert.equal(await WeeklyReport.countDocuments(), 1);
  });
});

describe('weekly report input', () => {
  test('refuses a backwards range, no or too many rows, long or empty text, and extra fields', async () => {
    const row = (i) => ({ name: `n${i}`, description: '' });
    for (const bad of [{ endDate: '2026-11-30' }, { items: [] }, { items: Array.from({ length: 21 }, (_, i) => row(i)) }, { items: [{ name: 'x'.repeat(61) }] }, { items: [{ name: 'a', description: 'x'.repeat(41) }] }, { items: [{ name: '  ' }] }, { startDate: '2026-02-30' }, { createdBy: 'x' }]) {
      assert.equal((await admin.api.post('/weekly-reports', report(bad))).status, 400, JSON.stringify(bad));
    }
    assert.equal(await WeeklyReport.countDocuments(), 0);
  });

  test('trims text, accepts 20 rows and the same day, and publishes and deletes', async () => {
    const id = await make({ startDate: '2026-12-03', endDate: '2026-12-03', items: Array.from({ length: 20 }, () => ({ name: '  নাম  ', description: '  ' })) });
    const saved = (await admin.api.get(`/weekly-reports/${id}`)).data;
    assert.deepEqual([saved.items.length, saved.items[0]], [20, { name: 'নাম', description: '' }]);
    assert.equal((await admin.api.put(`/weekly-reports/${id}`, report({ status: 'published' }))).status, 200);
    assert.equal((await mentor.api.get('/weekly-reports')).data.length, 1);
    assert.equal((await admin.api.delete(`/weekly-reports/${id}`)).status, 200);
    assert.equal((await admin.api.get(`/weekly-reports/${id}`)).status, 404);
  });
});
