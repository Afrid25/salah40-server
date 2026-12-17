import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { makeSignature } from 'better-auth/crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { hashPassword } from '../src/crypto.js';
import { Account, Cycle, Enrollment, MentorAuthorization, Participant, Series, Session, User } from '../src/models/index.js';
import { addDays, cycleEnd, todayIn } from '../src/domain/dates.js';

export const AUTH_ENV = { BETTER_AUTH_SECRET: 'test-secret-'.repeat(4), GOOGLE_CLIENT_ID: 'test-id', GOOGLE_CLIENT_SECRET: 'test-secret' };
/** Everyone makeUser can make an Admin, and the two addresses tests name. */
const ADMIN_EMAILS = ['owner@example.com', 'admin@example.com', ...Array.from({ length: 500 }, (_, i) => `admin${i}@example.com`)].join();
export const PASSWORD = 'correct horse battery';
export const today = () => todayIn('Asia/Dhaka');

/** A real MongoDB replica set and a real HTTP server. */
export async function startWorld(overrides = {}) {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const config = loadConfig({
    NODE_ENV: 'test', MONGODB_URI: mongo.getUri('salah40'), APP_ORIGIN: 'http://localhost:3000',
    ...AUTH_ENV, ADMIN_EMAILS, MINOR_REGISTRATION_ENABLED: 'true',
    ...overrides,
  });
  await mongoose.connect(config.MONGODB_URI);
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  const listen = (cfg) => new Promise((resolve) => {
    const server = createApp({ config: cfg }).listen(0, () => resolve(server));
  });
  const servers = [await listen(config)];
  const base = (server) => `http://127.0.0.1:${server.address().port}/api`;
  return {
    config, url: base(servers[0]),
    /** A second server with different settings on the same database. */
    async with(changes) {
      const server = await listen({ ...config, ...changes });
      servers.push(server);
      return base(server);
    },
    async reset() {
      await Promise.all(Object.values(mongoose.models).map((m) => m.deleteMany({})));
    },
    async stop() {
      for (const s of servers) { s.closeAllConnections(); s.close(); }
      await mongoose.disconnect();
      await mongo.stop();
    },
  };
}

export const ORIGIN = 'http://localhost:3000';
const COOKIE = 'better-auth.session_token';

export class Client {
  constructor(url, cookie = null) { Object.assign(this, { url, cookie }); }
  async call(method, path, data, headers = {}) {
    const res = await fetch(this.url + path, {
      method,
      headers: {
        ...(data !== undefined && { 'content-type': 'application/json' }),
        ...(this.cookie && { cookie: this.cookie }), origin: ORIGIN, ...headers,
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const setCookie = res.headers.getSetCookie().find((c) => c.startsWith(`${COOKIE}=`));
    if (setCookie) [this.cookie] = setCookie.split(';');
    const text = await res.text();
    const json = res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null;
    // BetterAuth's own routes answer without our envelope.
    return { status: res.status, text, cookie: setCookie, data: json?.data, code: json?.error?.code ?? json?.code, details: json?.error?.details, meta: json?.meta };
  }
  get(path) { return this.call('GET', path); }
  post(path, data = {}) { return this.call('POST', path, data); }
  put(path, data) { return this.call('PUT', path, data); }
  patch(path, data) { return this.call('PATCH', path, data); }
  delete(path) { return this.call('DELETE', path); }
  childSignIn(username, password = PASSWORD) { return this.post('/auth/sign-in/username', { username, password }); }
}

let n = 0;
/** Signs a user in directly, as if through the gate. */
export async function signIn(url, user, createdAt = new Date()) {
  const token = randomUUID();
  await Session.create({ userId: user._id, token, expiresAt: new Date(Date.now() + 3_600_000), createdAt });
  return new Client(url, `${COOKIE}=${encodeURIComponent(`${token}.${await makeSignature(token, AUTH_ENV.BETTER_AUTH_SECRET)}`)}`);
}

let passwordHash;
export async function makeUser(url, role, extra = {}) {
  n += 1;
  passwordHash ??= await hashPassword(PASSWORD);
  const isChild = role === 'PARTICIPANT';
  const user = await User.create({
    role, name: `${role} ${n}`, status: 'ACTIVE', emailVerified: !isChild,
    ...(isChild ? { username: `kid${n}`, email: `${n}@child.salah40.invalid` } : { email: `${role.toLowerCase()}${n}@example.com` }), ...extra,
  });
  if (isChild) await Account.create({ userId: user._id, providerId: 'credential', accountId: user.id, password: passwordHash });
  if (role === 'MENTOR') await MentorAuthorization.create({ userId: user._id, email: user.email, status: 'AUTHORIZED', authorizedAt: new Date() });
  return { user, api: await signIn(url, user) };
}

/** A cycle which began `startedDaysAgo` days ago; negative is in the future. */
export async function makeCycle(startedDaysAgo = 5, extra = {}) {
  const series = await Series.findOne() ?? await Series.create({ name: 'Rizazul Fazar', timeZone: 'Asia/Dhaka' });
  const startDate = addDays(today(), -startedDaysAgo);
  const number = await Cycle.countDocuments() + 1;
  return Cycle.create({ seriesId: series._id, number, startDate, endDate: cycleEnd(startDate), ...extra });
}

export async function makeParticipant(url, mentor, cycle, extra = {}) {
  n += 1;
  const participant = await Participant.create({ code: `S40-T${n}`, publicCode: `P-T${n}`, displayName: `Child ${n}`, birthDate: addDays(today(), -365 * 10), ...extra });
  const { user, api } = await makeUser(url, 'PARTICIPANT', { participantId: participant._id });
  await Participant.updateOne({ _id: participant._id }, { userId: user._id });
  const enrollment = await Enrollment.create({ participantId: participant._id, cycleId: cycle._id, mentorId: mentor.user._id, enrolledOn: cycle.startDate });
  return { participant, user, api, enrollment };
}

export const entry = (extra = {}) => ({ kind: 'ON_TIME', date: today(), prayer: 'FAJR', location: 'MOSQUE', congregation: true, requestKey: randomUUID(), ...extra });
export const qazaEntry = (extra = {}) => ({ kind: 'QAZA', date: today(), prayer: 'FAJR', requestKey: randomUUID(), ...extra });
