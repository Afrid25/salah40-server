// Recording a prayer must never hang. If the API dies mid-save, MongoDB keeps that save's hold on the
// child's record for up to a minute; the next save used to retry silently until the browser gave up.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import mongoose from 'mongoose';
import { AttendanceRequest, Enrollment, PrayerRecord } from '../src/models/index.js';
import { PRAYERS } from '../src/domain/rules.js';
import { inTx } from '../src/services/audit.js';
import { entry, makeCycle, makeParticipant, makeUser, startWorld } from './helpers.js';

let w; let mentor; let child;
before(async () => {
  w = await startWorld();
  mentor = await makeUser(w.url, 'MENTOR');
  child = await makeParticipant(w.url, mentor, await makeCycle());
});
after(() => w.stop());
const path = () => `/enrollments/${child.enrollment.id}/attendance`;
const clear = () => Promise.all([PrayerRecord.deleteMany({}), AttendanceRequest.deleteMany({})]);

describe('recording a prayer', () => {
  for (const who of ['mentor', 'child']) {
    for (const location of ['MOSQUE', 'HOME']) {
      for (const prayer of PRAYERS) {
        test(`${who}: ${prayer} at ${location}`, async () => {
          await clear();
          const res = await { mentor, child }[who].api.post(path(), entry({ prayer, location, congregation: location === 'MOSQUE' }));
          assert.deepEqual([res.status, res.data?.status], [200, who === 'mentor' ? 'ACCEPTED' : 'PENDING'], res.text);
        });
      }
    }
  }
  test('all five at once', async () => {
    await clear();
    const all = await Promise.all(PRAYERS.map((prayer) => mentor.api.post(path(), entry({ prayer }))));
    assert.deepEqual(all.map((r) => r.status), [200, 200, 200, 200, 200]);
  });
  test('answers in seconds while an abandoned save holds the record, and works once it is gone', async () => {
    await clear();
    const abandoned = await mongoose.startSession();
    abandoned.startTransaction();
    await Enrollment.updateOne({ _id: child.enrollment._id }, { $inc: { writes: 1 } }, { session: abandoned });
    const started = Date.now();
    const tried = entry();
    const res = await mentor.api.post(path(), tried);
    assert.deepEqual([res.status, res.code], [503, 'BUSY']);
    assert.ok(Date.now() - started < 12_000, 'well inside the 30 seconds a proxy waits');
    assert.equal(await PrayerRecord.countDocuments(), 0);
    await abandoned.abortTransaction();
    await abandoned.endSession();
    assert.equal((await mentor.api.post(path(), tried)).status, 200);
    const again = await mentor.api.post(path(), tried); // the same key: an answer that got lost is not an error
    assert.deepEqual([again.status, await PrayerRecord.countDocuments()], [200, 1]);
  });
  test('an ordinary error is passed on at once', async () => {
    await assert.rejects(inTx(async () => { throw new Error('plain'); }, 0), /plain/);
  });
});
