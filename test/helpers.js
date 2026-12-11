import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import * as OTPAuth from 'otpauth';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { hashPassword } from '../src/crypto.js';
import { Cycle, Enrollment, MentorAuthorization, Participant, Series, Session, User } from '../src/models/index.js';
import { startSession } from '../src/services/auth.js';
import { addDays, cycleEnd, todayIn } from '../src/domain/dates.js';

export const AUTH_ENV = { BETTER_AUTH_SECRET: 'test-secret-'.repeat(4), GOOGLE_CLIENT_ID: 'test-id', GOOGLE_CLIENT_SECRET: 'test-secret' };
export const PASSWORD = 'correct horse battery';
export const today = () => todayIn('Asia/Dhaka');

/** A real MongoDB replica set and a real HTTP server. */
export async function startWorld(overrides = {}) {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const config = loadConfig({
    NODE_ENV: 'test', MONGODB_URI: mongo.getUri('salah40'), APP_ORIGIN: 'http://localhost:3000',
    ENCRYPTION_KEY: 'ab'.repeat(32), ...AUTH_ENV, AUTH_RATE_LIMIT: '1000', MINOR_REGISTRATION_ENABLED: 'true',
    TRACKER_REGISTRATION_ENABLED: 'true', ...overrides,
  });
  await mongoose.connect(config.MONGODB_URI);
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  const mail = [];
  const listen = (cfg) => new Promise((resolve) => {
    const server = createApp({ config: cfg, mailer: { send: async (m) => { mail.push(m); } } }).listen(0, () => resolve(server));
  });
  const servers = [await listen(config)];
  const base = (server) => `http://127.0.0.1:${server.address().port}/api`;
  return {
    config, mail, url: base(servers[0]),
    /** A second server with different settings on the same database. */
    async with(changes) {
      const server = await listen({ ...config, ...changes });
      servers.push(server);
      return base(server);
    },
    async reset() {
      mail.length = 0;
      await Promise.all(Object.values(mongoose.models).map((m) => m.deleteMany({})));
    },
    async stop() {
      for (const s of servers) { s.closeAllConnections(); s.close(); }
      await mongoose.disconnect();
      await mongo.stop();
    },
  };
}

export class Client {
  constructor(url, token = null, csrf = null) { Object.assign(this, { url, token, csrf }); }
  async call(method, path, data, headers = {}) {
    const res = await fetch(this.url + path, {
      method,
      headers: {
        ...(data !== undefined && { 'content-type': 'application/json' }),
        ...(this.token && { cookie: `s40_session=${this.token}` }), ...(this.csrf && { 'x-csrf-token': this.csrf }), ...headers,
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith('s40_session='));
    if (cookie) this.token = cookie.split(';')[0].split('=')[1];
    const text = await res.text();
    const json = res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null;
    if (json?.data?.csrf) this.csrf = json.data.csrf;
    return { status: res.status, text, cookie, data: json?.data, code: json?.error?.code, meta: json?.meta };
  }
  get(path) { return this.call('GET', path); }
  post(path, data = {}) { return this.call('POST', path, data); }
  put(path, data) { return this.call('PUT', path, data); }
  patch(path, data) { return this.call('PATCH', path, data); }
}

let n = 0;
/** Signs a user in directly, with the second factor done. */
export async function signIn(url, user, mfa = true) {
  const { token, session } = await startSession(user);
  if (mfa) await Session.updateOne({ _id: session._id }, { mfa: true });
  return new Client(url, token, session.csrf);
}

let passwordHash;
export async function makeUser(url, role, extra = {}) {
  n += 1;
  passwordHash ??= await hashPassword(PASSWORD);
  const user = await User.create({ role, loginId: `${role.toLowerCase()}${n}@example.com`, name: `${role} ${n}`, status: 'ACTIVE', passwordHash, ...(role === 'MENTOR' && { emailVerifiedAt: new Date() }), ...extra });
  if (role === 'MENTOR') await MentorAuthorization.create({ userId: user._id, email: user.loginId, status: 'AUTHORIZED', authorizedAt: new Date() });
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
  const participant = await Participant.create({ code: `S40-T${n}`, publicCode: `P-T${n}`, consentStatus: 'GRANTED', displayName: `Child ${n}`, birthDate: addDays(today(), -365 * 10), ...extra });
  const { user, api } = await makeUser(url, 'PARTICIPANT', { loginId: participant.code.toLowerCase(), participantId: participant._id });
  await Participant.updateOne({ _id: participant._id }, { userId: user._id });
  const enrollment = await Enrollment.create({ participantId: participant._id, cycleId: cycle._id, mentorId: mentor.user._id, enrolledOn: cycle.startDate });
  return { participant, user, api, enrollment };
}

export const entry = (extra = {}) => ({ kind: 'ON_TIME', date: today(), prayer: 'FAJR', location: 'MOSQUE', congregation: true, requestKey: randomUUID(), ...extra });
export const qazaEntry = (extra = {}) => ({ kind: 'QAZA', date: today(), prayer: 'FAJR', requestKey: randomUUID(), ...extra });
export const totpCode = (secret, at = Date.now()) => new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret) }).generate({ timestamp: at });
