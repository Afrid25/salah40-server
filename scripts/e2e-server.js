// For browser tests only: a throwaway database, an Admin, a pretend Google and a pretend mailbox.
import '../test/fakeGoogle.js';
import express from 'express';
import { startWorld } from '../test/helpers.js';
import { createApp } from '../src/app.js';
import { addDays, diffDays, todayIn } from '../src/domain/dates.js';
import { Cycle, Enrollment, Participant, PrayerRecord, QazaRecord, User } from '../src/models/index.js';
import { setAdmin } from '../src/services/admins.js';
import { rollCycles } from '../src/services/cycles.js';
import { outbox } from '../src/services/mail.js';

if (process.env.NODE_ENV === 'production') throw new Error('Never run this in production');
const DAYS_BACK = 42; // far enough for a cycle that began today to be finalized

/** Moves a whole cycle into the past, as if the days had gone by. */
async function age() {
  const move = async (model, filter, fields) => {
    for (const doc of await model.find(filter).sort({ _id: 1 })) {
      await model.updateOne({ _id: doc._id }, Object.fromEntries(fields.map((f) => [f, addDays(doc[f], -DAYS_BACK)])));
    }
  };
  const cycle = await Cycle.findOne().sort({ number: -1 });
  await move(Cycle, { _id: cycle._id }, ['startDate', 'endDate']);
  await move(Enrollment, { cycleId: cycle._id }, ['enrolledOn']);
  const enrollmentId = { $in: await Enrollment.distinct('_id', { cycleId: cycle._id }) };
  await move(PrayerRecord, { enrollmentId }, ['date']);
  await move(QazaRecord, { enrollmentId }, ['originalDate']);
  await rollCycles();
}

/**
 * As if one participant had joined `days` days ago, so tests can send late entries. Their cycle
 * starts earlier too when it must; it stays the one running.
 */
async function backdate({ enrollmentId, days }) {
  const enrollment = await Enrollment.findById(enrollmentId);
  const enrolledOn = addDays(todayIn(config.TIME_ZONE), -days);
  const cycle = await Cycle.findById(enrollment.cycleId);
  if (cycle.startDate > enrolledOn) {
    const shift = diffDays(cycle.startDate, enrolledOn);
    await Cycle.updateOne({ _id: cycle._id }, { startDate: enrolledOn, endDate: addDays(cycle.endDate, shift) });
  }
  await Enrollment.updateOne({ _id: enrollment._id }, { enrolledOn });
}

const world = await startWorld({ APP_ORIGIN: process.env.APP_ORIGIN ?? 'http://localhost:3100', PROXY_SECRET: process.env.PROXY_SECRET ?? '', TOP_CACHE_SECONDS: '5' });
const { config } = world;
const addAdmin = () => setAdmin({ email: 'admin@example.com', name: 'Admin' }, config);
await addAdmin();
const app = express();
app.get('/api/e2e/outbox', (_req, res) => res.json(outbox));
/** Back to how this server starts: an empty database with only the Admin. */
app.post('/api/e2e/reset', async (_req, res) => {
  await world.reset();
  outbox.length = 0;
  await addAdmin();
  res.json({});
});
app.post('/api/e2e/age', async (_req, res) => { await age(); res.json({}); });
app.post('/api/e2e/backdate', express.json(), async (req, res) => { await backdate(req.body); res.json({}); });
app.use(createApp({ config }));
// Longer than the website's proxy keeps an idle socket, so it never reuses one this server just closed.
const server = app.listen(4100, '127.0.0.1');
server.keepAliveTimeout = 65_000;
