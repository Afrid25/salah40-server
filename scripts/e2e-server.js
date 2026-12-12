// For browser tests only: a throwaway database, an Admin, a pretend Google and a pretend mailbox.
import '../test/fakeGoogle.js';
import express from 'express';
import { startWorld } from '../test/helpers.js';
import { createApp } from '../src/app.js';
import { addDays } from '../src/domain/dates.js';
import { Cycle, Enrollment, PrayerRecord, QazaRecord } from '../src/models/index.js';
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

const { config } = await startWorld({ APP_ORIGIN: process.env.APP_ORIGIN ?? 'http://localhost:3100', PROXY_SECRET: process.env.PROXY_SECRET ?? '' });
await setAdmin({ email: 'admin@example.com', name: 'Admin' }, config);
const app = express();
app.get('/api/e2e/outbox', (_req, res) => res.json(outbox));
app.post('/api/e2e/age', async (_req, res) => { await age(); res.json({}); });
app.use(createApp({ config }));
app.listen(4100, '127.0.0.1');
