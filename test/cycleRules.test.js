// Owner decisions of 2026-12-12: each cycle keeps the ranking rules it started with,
// and its awards can change until its results are final.
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { AuditLog, Cycle, Enrollment, PrayerRecord, RankingSnapshot } from '../src/models/index.js';
import { addDays, cycleEnd } from '../src/domain/dates.js';
import { RULE_SETS, currentRulesVersion, qualifies, RANKING_CRITERIA } from '../src/domain/ranking.js';
import { catchUp } from '../src/services/daily.js';
import { fixStartedRules } from '../src/services/cycles.js';
import { makeCycle, makeParticipant, makeUser, startWorld, today } from './helpers.js';

let w; let admin; let mentor; let cycle; let child;
before(async () => { w = await startWorld(); });
after(() => w.stop());
beforeEach(async () => {
  await w.reset();
  admin = await makeUser(w.url, 'ADMIN');
  mentor = await makeUser(w.url, 'MENTOR');
  cycle = await makeCycle();
  child = await makeParticipant(w.url, mentor, cycle);
});

const expect = (res, status, code) => {
  assert.equal(res.status, status, JSON.stringify(res));
  if (code) assert.equal(res.code, code);
  return res;
};
const saved = () => Cycle.findById(cycle._id).lean();
const ranking = async () => expect(await admin.api.get(`/admin/cycles/${cycle.id}/ranking`), 200).data;
/** Moves the cycle into the past, far enough to be finalized; its saved rules stay. */
const end = async () => {
  const startDate = addDays(today(), -60);
  await Cycle.updateOne({ _id: cycle._id }, { startDate, endDate: cycleEnd(startDate) });
  await Enrollment.updateMany({}, { enrolledOn: startDate });
  cycle = await Cycle.findById(cycle._id);
};
const homePrayer = (date) => PrayerRecord.create({
  enrollmentId: child.enrollment._id, date, prayer: 'FAJR', kind: 'ON_TIME', location: 'HOME', congregation: false,
  verification: 'VERIFIED', source: 'MENTOR', submittedBy: mentor.user._id, verifiedBy: mentor.user._id, submittedOn: date, late: false,
});

describe('each cycle keeps the ranking rules it started with', () => {
  const NEXT = currentRulesVersion() + 1;
  // A rule change for the test only: prayers at home would count too.
  const changeRules = () => RULE_SETS.set(NEXT, { qualifies: (r) => qualifies({ ...r, location: 'MOSQUE', congregation: true }), criteria: RANKING_CRITERIA });
  afterEach(() => RULE_SETS.delete(NEXT));

  test('a cycle saves the version in force when it starts, and not before', async () => {
    const upcoming = await makeCycle(-3);
    await catchUp(w.config);
    assert.equal((await saved()).rulesVersion, currentRulesVersion());
    assert.equal((await Cycle.findById(upcoming._id).lean()).rulesVersion, undefined);
  });

  test('a rule change during an active cycle does not affect it, up to its final results', async () => {
    await catchUp(w.config);
    const started = (await saved()).rulesVersion;
    await homePrayer(cycle.startDate);
    changeRules();
    const upcoming = await makeCycle(-3);

    // The running cycle: live ranking, the top three and the child's own figures.
    assert.equal((await ranking())[0].onTimeMosqueCount, 0);
    const mine = expect(await mentor.api.get(`/enrollments/${child.enrollment.id}/progress`), 200).data;
    assert.equal(mine.metrics.onTimeMosqueCount, 0);
    assert.deepEqual(expect(await admin.api.get(`/cycles/${cycle.id}/top`), 200).data, []);

    // Only a cycle starting after the change gets the new rules.
    await fixStartedRules(upcoming.startDate);
    assert.equal((await Cycle.findById(upcoming._id).lean()).rulesVersion, NEXT);
    assert.equal((await saved()).rulesVersion, started);

    // The final results, and their snapshot, use the same version.
    await end();
    expect(await admin.api.post(`/admin/cycles/${cycle.id}/finalize`), 200);
    const snapshot = await RankingSnapshot.findOne({ cycleId: cycle._id }).lean();
    assert.equal(snapshot.rulesVersion, started);
    assert.equal(snapshot.entries[0].onTimeMosqueCount, 0);
    assert.equal((await ranking())[0].onTimeMosqueCount, 0);
  });

  test('a cycle that started before versions were saved gets one on first use, once', async () => {
    await Promise.all([ranking(), ranking()]);
    assert.equal((await saved()).rulesVersion, currentRulesVersion());
    changeRules();
    await ranking();
    assert.equal((await saved()).rulesVersion, NEXT - 1);
  });
});

describe('awards can change until the results are final', () => {
  const put = (awards, c = cycle) => admin.api.put(`/admin/cycles/${c.id}/awards`, { awards });
  const changes = () => AuditLog.find({ action: 'AWARDS_CHANGED', cycleId: cycle._id }).sort({ createdAt: 1 }).lean();

  test('before the start, while running and after the end, each change audited', async () => {
    const upcoming = await makeCycle(-3);
    expect(await put([{ rank: 1, title: 'Book' }], upcoming), 200);
    expect(await put([{ rank: 1, title: 'Prize' }]), 200); // running
    await end();
    expect(await put([{ rank: 1, title: 'Gold' }, { rank: 2, title: 'Silver' }]), 200); // ended, not final
    assert.deepEqual((await saved()).awards, [{ rank: 1, title: 'Gold' }, { rank: 2, title: 'Silver' }]);
    const logged = await changes();
    assert.deepEqual(logged.map((a) => [a.actorId.toString(), a.details.before, a.details.after]), [
      [admin.user.id, [], [{ rank: 1, title: 'Prize' }]],
      [admin.user.id, [{ rank: 1, title: 'Prize' }], [{ rank: 1, title: 'Gold' }, { rank: 2, title: 'Silver' }]],
    ]);
    expect(await put([{ rank: 1, title: 'Prize' }, { rank: 1, title: 'Prize' }]), 400);
  });

  test('locked once finalized', async () => {
    await end();
    expect(await put([{ rank: 1, title: 'Gold' }]), 200);
    expect(await admin.api.post(`/admin/cycles/${cycle.id}/finalize`), 200);
    expect(await put([{ rank: 1, title: 'Changed' }]), 422, 'CYCLE_FINALIZED');
    assert.deepEqual((await saved()).awards, [{ rank: 1, title: 'Gold' }]);
    assert.equal((await changes()).length, 1);
  });
});
