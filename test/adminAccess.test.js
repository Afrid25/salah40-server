// Who is the Admin: sign-in by email or Google lands as ADMIN, and nothing else makes someone one.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Account, AuditLog, MentorAuthorization, User } from '../src/models/index.js';
import { hashPassword } from '../src/crypto.js';
import { setAdmin } from '../src/services/admins.js';
import { googleSignIn } from './fakeGoogle.js';
import { Client, makeCycle, makeParticipant, makeUser, PASSWORD, signIn, startWorld } from './helpers.js';

const OWNER = 'owner@example.com'; // in the tests' ADMIN_EMAILS
const OUTSIDER = 'outsider@example.com'; // not in it

let w;
before(async () => { w = await startWorld(); });
after(() => w.stop());
beforeEach(() => w.reset());

/** Signs in with email and password from a page, as the browser would. */
async function emailSignIn(email, portal, url = w.url) {
  const client = new Client(url);
  const res = await client.call('POST', '/auth/sign-in/email', { email, password: PASSWORD }, portal ? { 'x-portal': portal } : {});
  return { client, res };
}
const me = async (client) => (await client.get('/me')).data;

describe('the Admin', () => {
  test('signs in with email and password on the Admin page and is ADMIN', async () => {
    await setAdmin({ email: OWNER, name: 'Owner', password: PASSWORD }, w.config);
    const { client, res } = await emailSignIn(OWNER, 'admin');
    assert.equal(res.status, 200, res.text);
    assert.equal((await me(client)).role, 'ADMIN');
    assert.equal((await client.get('/admin/waiting')).status, 200);
  });

  test('signs in with Google on the Admin page and is ADMIN, landing on the dashboard', async () => {
    await setAdmin({ email: OWNER, name: 'Owner' }, w.config);
    const res = await googleSignIn(w.url, w.config.APP_ORIGIN, OWNER, { portal: 'admin' });
    assert.deepEqual([res.error, res.path], [null, '/']);
    assert.equal((await me(new Client(w.url, res.cookie.split(';')[0]))).role, 'ADMIN');
  });

  test('a Mentor signing in on the Admin page is refused, and their own session is untouched', async () => {
    const mentor = await makeUser(w.url, 'MENTOR');
    await Account.create({ userId: mentor.user._id, providerId: 'credential', accountId: mentor.user.id, password: await hashPassword(PASSWORD) });
    const { client, res } = await emailSignIn(mentor.user.email, 'admin');
    assert.notEqual(res.status, 200);
    assert.equal(await me(client), null);
    assert.equal((await me(mentor.api)).role, 'MENTOR');
    assert.equal((await mentor.api.get('/admin/waiting')).status, 403);
  });

  test('role ADMIN set by hand for an address outside ADMIN_EMAILS gives nothing', async () => {
    const user = await User.create({ role: 'ADMIN', status: 'ACTIVE', name: 'Hand made', email: OUTSIDER, emailVerified: true });
    await Account.create({ userId: user._id, providerId: 'credential', accountId: user.id, password: await hashPassword(PASSWORD) });
    const { client, res } = await emailSignIn(OUTSIDER, 'admin');
    assert.notEqual(res.status, 200);
    assert.equal(await me(client), null);
    const planted = await signIn(w.url, user); // even a valid session planted in the database is not let in
    assert.equal(await me(planted), null);
    assert.equal((await planted.get('/admin/waiting')).status, 401);
  });

  test('with ADMIN_EMAILS empty, nobody is an Admin, and set-admin refuses', async () => {
    await setAdmin({ email: OWNER, name: 'Owner', password: PASSWORD }, w.config);
    const url = await w.with({ ADMIN_EMAILS: [] });
    const { client, res } = await emailSignIn(OWNER, 'admin', url);
    assert.notEqual(res.status, 200);
    assert.equal(await me(client), null);
    await assert.rejects(setAdmin({ email: OWNER, name: 'Owner' }, { ...w.config, ADMIN_EMAILS: [] }), /NOT_IN_ADMIN_EMAILS/);
  });

  test('set-admin refuses an address that is a Mentor', async () => {
    const mentor = await makeUser(w.url, 'MENTOR', { email: OWNER });
    assert.ok(await MentorAuthorization.exists({ userId: mentor.user._id }));
    await assert.rejects(setAdmin({ email: OWNER, name: 'Owner' }, w.config), /EMAIL_IN_USE/);
    assert.equal((await User.findById(mentor.user._id)).role, 'MENTOR');
  });
});

describe('Admin screens', () => {
  test('the audit log filters by action, by who acted and by outcome', async () => {
    const { user } = await setAdmin({ email: OWNER, name: 'Owner' }, w.config);
    const admin = await signIn(w.url, user);
    await AuditLog.create([
      { action: 'MENTOR_AUTHORIZED', actorRole: 'ADMIN', actorId: user._id },
      { action: 'SIGN_IN_REFUSED', actorRole: 'SYSTEM', outcome: 'REFUSED' },
      { action: 'RECORD_VERIFIED', actorRole: 'MENTOR' },
    ]);
    const actions = async (query) => (await admin.get(`/admin/audit?${query}`)).data.map((a) => a.action);
    assert.deepEqual(await actions('action=MENTOR_AUTHORIZED'), ['MENTOR_AUTHORIZED']);
    assert.deepEqual(await actions('actorRole=MENTOR'), ['RECORD_VERIFIED']);
    assert.deepEqual(await actions('outcome=REFUSED'), ['SIGN_IN_REFUSED']);
    const filtered = await admin.get('/admin/audit?actorRole=SYSTEM&outcome=REFUSED');
    assert.equal(filtered.meta.total, 1);
    for (const bad of ['action=drop()', 'actorRole=ROOT', 'outcome=MAYBE', 'action=A&action=B']) {
      assert.equal((await admin.get(`/admin/audit?${bad}`)).status, 400, bad);
    }
  });

  test('the participant list names who added each child, for staff only', async () => {
    const mentor = await makeUser(w.url, 'MENTOR', { name: 'Amina' });
    const cycle = await makeCycle();
    const child = await makeParticipant(w.url, mentor, cycle);
    const { user } = await setAdmin({ email: OWNER, name: 'Owner' }, w.config);
    const [entry] = (await (await signIn(w.url, user)).get(`/enrollments?cycleId=${cycle.id}`)).data;
    assert.deepEqual([entry.addedBy, entry.mentorId], ['Amina', mentor.user.id]); // the id stays an id
    const [own] = (await child.api.get('/enrollments')).data;
    assert.equal(own.addedBy, undefined); // a child sees no names
  });
});
