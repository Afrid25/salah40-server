// BetterAuth, mounted at /api/auth.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import mongoose from 'mongoose';
import { createAuth } from '../src/auth.js';
import { PASSWORD, startWorld } from './helpers.js';

const ORIGIN = 'http://localhost:3000';
const HIDDEN_EMAIL = 'x1@child.salah40.invalid';
let w; let context; let childId;
const post = async (path, data, headers = {}) => {
  const res = await fetch(`${w.url}/auth${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers }, body: JSON.stringify(data) });
  return { status: res.status, text: await res.text(), cookie: res.headers.getSetCookie().find((c) => c.includes('session_token')) };
};
const signIn = (extra = {}) => post('/sign-in/username', { username: 'Abdul_1', password: PASSWORD, ...extra });
const stored = (name, filter) => mongoose.connection.db.collection(name).findOne(filter);

before(async () => {
  w = await startWorld();
  context = await createAuth(w.config).$context;
  const user = await context.internalAdapter.createUser({ email: HIDDEN_EMAIL, name: 'Child', username: 'Abdul_1', role: 'PARTICIPANT', status: 'ACTIVE', emailVerified: false });
  childId = user.id;
  await context.internalAdapter.linkAccount({ providerId: 'credential', accountId: childId, userId: childId, password: await context.password.hash(PASSWORD) });
});
after(() => w.stop());

describe('BetterAuth', () => {
  test('is mounted', async () => assert.deepEqual(await (await fetch(`${w.url}/auth/ok`)).json(), { ok: true }));

  test('a username signs in, with a lax HTTP-only cookie and an argon2 password', async () => {
    const res = await signIn();
    assert.equal(res.status, 200, res.text);
    assert.match(res.cookie, /HttpOnly/i);
    assert.match(res.cookie, /SameSite=Lax/i);
    assert.match((await stored('account', { providerId: 'credential' })).password, /^\$argon2id\$/);
    assert.ok((await stored('session', {})).userId instanceof mongoose.Types.ObjectId); // the same kind Mongoose uses
    assert.equal((await signIn({ password: 'wrong password' })).status, 401);
  });

  test('a hidden email cannot sign in, and sign-up does not exist', async () => {
    assert.equal((await post('/sign-in/email', { email: HIDDEN_EMAIL, password: PASSWORD })).status, 401);
    assert.equal((await post('/sign-up/email', { email: 'new@example.com', password: PASSWORD, name: 'New', role: 'ADMIN' })).status, 404);
  });

  test('a role sent by the client changes nothing', async () => {
    const res = await signIn({ role: 'ADMIN' });
    const changed = await post('/update-user', { role: 'ADMIN' }, { cookie: res.cookie.split(';')[0] });
    assert.equal(changed.status, 404);
    assert.equal((await stored('user', { username: 'abdul_1' })).role, 'PARTICIPANT');
  });

  test('Google asks which account, and refuses tokens sent directly', async () => {
    const res = await post('/sign-in/social', { provider: 'google', disableRedirect: true });
    const { searchParams } = new URL(JSON.parse(res.text).url);
    assert.equal(searchParams.get('prompt'), 'select_account');
    assert.equal(searchParams.get('redirect_uri'), `${ORIGIN}/api/auth/callback/google`);
    assert.equal((await post('/sign-in/social', { provider: 'google', idToken: { token: 'x' } })).status, 404);
  });

  test('the parts this app does not use do not exist', async () => {
    const cookie = (await signIn()).cookie.split(';')[0];
    for (const path of ['/update-user', '/change-password', '/link-social', '/unlink-account', '/change-email', '/delete-user', '/set-password', '/sign-up/email', '/sign-in/username/']) {
      assert.equal((await post(path, {}, { cookie })).status, 404, path);
    }
    for (const path of ['/get-session', '/list-sessions', '/list-accounts']) assert.equal((await fetch(`${w.url}/auth${path}`, { headers: { cookie } })).status, 404, path);
  });

  test('cookies are Secure in production', async () => {
    const { authCookies } = await createAuth({ ...w.config, APP_ORIGIN: 'https://salah40.example' }).$context;
    const { name, attributes } = authCookies.sessionToken;
    assert.match(name, /^__Secure-/);
    assert.deepEqual([attributes.secure, attributes.httpOnly, attributes.sameSite], [true, true, 'lax']);
  });

  test('another site cannot use a session', async () => {
    const { cookie } = await signIn();
    assert.equal((await post('/sign-out', {}, { cookie: cookie.split(';')[0], origin: 'https://evil.example' })).status, 403);
  });
});
