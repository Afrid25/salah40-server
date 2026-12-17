// The home feed: today's counts for everyone, funds for staff only, notices from the Admin.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { addDays } from '../src/domain/dates.js';
import { AuditLog, FundEntry, Notice } from '../src/models/index.js';
import { Client, entry, makeCycle, makeParticipant, makeUser, startWorld, today } from './helpers.js';

let w; let admin; let mentor; let child; let cycle;
before(async () => { w = await startWorld(); });
after(() => w.stop());
beforeEach(async () => {
  await w.reset();
  admin = await makeUser(w.url, 'ADMIN');
  mentor = await makeUser(w.url, 'MENTOR');
  cycle = await makeCycle(5);
  child = await makeParticipant(w.url, mentor, cycle);
});
const add = (fields = {}, who = admin) => who.api.post('/admin/funds/entries', { fund: 'TABARRUK', type: 'IN', amount: 500, date: today(), note: 'gift', ...fields });
const audited = (action) => AuditLog.countDocuments({ action });

describe('fund balances', () => {
  test('are in minus out, per fund, and the two funds stay apart', async () => {
    await add({ amount: 1000 }); await add({ type: 'OUT', amount: 250 }); await add({ fund: 'PRIZE', amount: 40 });
    const { data } = await admin.api.get('/admin/funds');
    assert.equal(data.find((f) => f.fund === 'TABARRUK').balance, 750);
    assert.equal(data.find((f) => f.fund === 'PRIZE').balance, 40);
  });

  test('start at zero, and the ledger runs its balance oldest to newest', async () => {
    assert.deepEqual((await admin.api.get('/admin/funds')).data.map((f) => f.balance), [0, 0]);
    await add({ amount: 100, date: addDays(today(), -2) }); await add({ type: 'OUT', amount: 30, date: addDays(today(), -1) }); await add({ amount: 5 });
    const { data } = await admin.api.get('/admin/funds/ledger?fund=TABARRUK');
    assert.deepEqual(data.map((e) => e.balanceAfter), [75, 70, 100], 'newest first');
    const some = await admin.api.get(`/admin/funds/ledger?fund=TABARRUK&from=${addDays(today(), -1)}`);
    assert.deepEqual(some.data.map((e) => e.balanceAfter), [75, 70], 'a date filter still shows the true running balance');
  });

  test('warn, not block, when a fund would go below zero', async () => {
    const res = await add({ type: 'OUT', amount: 100 });
    assert.equal(res.status, 200);
    assert.equal(res.data.isNegative, true);
    assert.equal(res.data.balanceAfter, -100);
  });
});

describe('fund validation', () => {
  test('refuses fractions, zero, huge amounts, a long note, an unknown fund and extra fields', async () => {
    for (const bad of [{ amount: 1.5 }, { amount: 0 }, { amount: -5 }, { amount: 10_000_001 }, { note: 'x'.repeat(201) }, { fund: 'OTHER' }, { type: 'MOVE' }, { date: '2026-02-30' }, { createdBy: 'me' }]) {
      assert.equal((await add(bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal(await FundEntry.countDocuments(), 0);
  });
});

describe('reversing an entry', () => {
  test('adds the opposite entry linked to the first, audited, and cannot be edited or deleted', async () => {
    const { data } = await add({ amount: 300 });
    const res = await admin.api.post(`/admin/funds/entries/${data.id}/reverse`, { reason: 'typed the wrong amount' });
    assert.equal(res.status, 200, res.text);
    const rows = await FundEntry.find().sort({ createdAt: 1 });
    assert.equal(rows.length, 2);
    assert.equal(rows[1].type, 'OUT'); assert.equal(rows[1].amount, 300); assert.equal(String(rows[1].reversesId), data.id);
    assert.equal((await admin.api.get('/admin/funds')).data[0].balance, 0);
    assert.equal((await admin.api.get('/admin/funds/ledger?fund=TABARRUK')).data.find((e) => e.id === data.id || String(e._id) === data.id).isReversed, true);
    assert.equal(await audited('FUND_ENTRY_REVERSED'), 1);
    assert.equal((await admin.api.put(`/admin/funds/entries/${data.id}`, {})).status, 404);
    assert.equal((await admin.api.delete(`/admin/funds/entries/${data.id}`)).status, 404);
  });

  test('only once, never a reversal itself, and not an unknown entry', async () => {
    const { data } = await add();
    const reverse = (id) => admin.api.post(`/admin/funds/entries/${id}/reverse`, { reason: 'oops' });
    const first = await reverse(data.id);
    assert.equal((await reverse(data.id)).code, 'ALREADY_REVERSED');
    assert.equal((await reverse(first.data.id)).code, 'CANNOT_REVERSE_A_REVERSAL');
    assert.equal((await reverse('0'.repeat(24))).status, 404);
    assert.equal((await admin.api.post(`/admin/funds/entries/${data.id}/reverse`, {})).status, 400);
  });
});

describe('who may see and change funds', () => {
  test('a child is refused every fund endpoint', async () => {
    for (const [method, path, payload] of [['get', '/feed/funds'], ['get', '/admin/funds'], ['get', '/admin/funds/ledger?fund=PRIZE'], ['get', '/admin/funds/ledger.csv?fund=PRIZE'], ['post', '/admin/funds/entries', {}]]) {
      assert.equal((await child.api[method](path, payload)).status, 403, path);
    }
  });

  test('a mentor reads the summary and last entries, and can change nothing', async () => {
    for (let i = 1; i <= 7; i += 1) await add({ amount: i });
    const { status, data } = await mentor.api.get('/feed/funds');
    assert.equal(status, 200);
    const tabarruk = data.find((f) => f.fund === 'TABARRUK');
    assert.equal(tabarruk.balance, 28);
    assert.equal(tabarruk.recent.length, 5);
    assert.ok(tabarruk.updatedAt);
    assert.equal((await add({}, mentor)).status, 403);
    assert.equal((await mentor.api.get('/admin/funds')).status, 403);
    assert.equal((await mentor.api.post(`/admin/funds/entries/${'0'.repeat(24)}/reverse`, { reason: 'x' })).status, 403);
    assert.equal(await FundEntry.countDocuments(), 7);
  });

  test('every Admin write is audited, with codes and numbers and not the note', async () => {
    await add({ note: 'private words' });
    assert.equal(await audited('FUND_ENTRY_ADDED'), 1);
    const log = await AuditLog.findOne({ action: 'FUND_ENTRY_ADDED' });
    assert.doesNotMatch(JSON.stringify(log.details), /private words/);
  });

  test('the CSV has a header and the running balance, and defuses spreadsheet formulas', async () => {
    await add({ note: '=HYPERLINK("x")' });
    const res = await admin.api.get('/admin/funds/ledger.csv?fund=TABARRUK');
    assert.equal(res.status, 200);
    assert.match(res.text, /date.*balance_after/);
    assert.match(res.text, /"'=HYPERLINK/);
  });
});

describe("today's counts", () => {
  test('give everyone the totals, a child never names or what waits, staff what waits', async () => {
    const other = await makeParticipant(w.url, mentor, cycle);
    await mentor.api.post(`/enrollments/${child.enrollment.id}/attendance`, entry({ prayer: 'FAJR' }));
    await child.api.post(`/enrollments/${other.enrollment.id}/attendance`, entry({ prayer: 'ISHA' })).catch(() => {});
    await other.api.post(`/enrollments/${other.enrollment.id}/attendance`, entry({ prayer: 'ISHA' }));
    const asChild = (await child.api.get('/feed/today-counts')).data;
    assert.equal(asChild.total, 2);
    assert.deepEqual(asChild.prayers.FAJR, { mosque: 1 });
    assert.deepEqual(asChild.prayers.ISHA, { mosque: 0 }, 'a child sees no pending count');
    assert.doesNotMatch(JSON.stringify(asChild), /displayName|name/);
    const asMentor = (await mentor.api.get('/feed/today-counts')).data;
    assert.deepEqual(asMentor.prayers.ISHA, { mosque: 0, pending: 1 });
    assert.equal((await admin.api.get('/feed/today-counts')).status, 200);
  });
  test('need a sign-in', async () => {
    assert.equal((await new Client(w.url).get('/feed/today-counts')).status, 401);
  });
});

const notice = (fields = {}) => ({ title: 'Eid prayers', body: 'At 8 am in the field.', ...fields });
describe('notices', () => {
  test('the Admin posts, edits and removes their own, audited, and everyone signed in reads them', async () => {
    const { data } = await admin.api.post('/admin/notices', notice());
    assert.equal((await admin.api.put(`/admin/notices/${data.id}`, { title: 'Eid prayers moved' })).status, 200);
    for (const who of [mentor, child, admin]) assert.equal((await who.api.get('/feed/notices')).data[0].title, 'Eid prayers moved');
    assert.equal((await admin.api.delete(`/admin/notices/${data.id}`)).status, 200);
    assert.equal((await child.api.get('/feed/notices')).data.length, 0);
    assert.deepEqual([await audited('NOTICE_POSTED'), await audited('NOTICE_EDITED'), await audited('NOTICE_DELETED')], [1, 1, 1]);
  });

  test('a mentor or child cannot post, edit or delete; another Admin cannot touch it', async () => {
    const { data } = await admin.api.post('/admin/notices', notice());
    for (const who of [mentor, child]) {
      assert.equal((await who.api.post('/admin/notices', notice())).status, 403);
      assert.equal((await who.api.put(`/admin/notices/${data.id}`, { title: 'x' })).status, 403);
      assert.equal((await who.api.delete(`/admin/notices/${data.id}`)).status, 403);
    }
    const second = await makeUser(w.url, 'ADMIN');
    assert.equal((await second.api.put(`/admin/notices/${data.id}`, { title: 'x' })).code, 'NOT_YOUR_NOTICE');
    assert.equal((await second.api.delete(`/admin/notices/${data.id}`)).code, 'NOT_YOUR_NOTICE');
    assert.equal(await Notice.countDocuments(), 1);
  });

  test('pinned first, then newest; one past its last day is hidden, one on its last day still shows', async () => {
    await admin.api.post('/admin/notices', notice({ title: 'old' }));
    await admin.api.post('/admin/notices', notice({ title: 'pinned', isPinned: true }));
    await admin.api.post('/admin/notices', notice({ title: 'new' }));
    await admin.api.post('/admin/notices', notice({ title: 'expired', expiresOn: addDays(today(), -1) }));
    await admin.api.post('/admin/notices', notice({ title: 'last day', expiresOn: today() }));
    assert.deepEqual((await child.api.get('/feed/notices')).data.map((n) => n.title), ['pinned', 'last day', 'new', 'old']);
    assert.equal((await admin.api.get('/admin/notices')).data.find((n) => n.title === 'expired').isExpired, true);
  });

  test('keep to their limits, and store text as given so it is only ever shown as text', async () => {
    for (const bad of [{ title: '' }, { title: 'x'.repeat(81) }, { body: 'x'.repeat(501) }, { expiresOn: 'soon' }, { extra: 1 }]) {
      assert.equal((await admin.api.post('/admin/notices', notice(bad))).status, 400, JSON.stringify(bad));
    }
    await admin.api.post('/admin/notices', notice({ title: '<b>hi</b>', body: '<script>alert(1)</script>' }));
    assert.equal((await mentor.api.get('/feed/notices')).data[0].body, '<script>alert(1)</script>');
  });
});
