import { Cycle, Enrollment, Milestone, Participant, PrayerRecord, QazaRecord } from '../models/index.js';
import { todayIn, addDays } from '../domain/dates.js';
import { MILESTONE_DAYS } from '../domain/rules.js';
import { denseRank, prayerCounts, rankingMetrics } from '../domain/ranking.js';
import { evaluateDays, newMilestones, streakOf } from '../domain/streak.js';
import { rulesVersionOf } from './cycles.js';

async function daysOf(enrollment, config, now) {
  const [cycle, records, qazas] = await Promise.all([
    Cycle.findById(enrollment.cycleId).lean(),
    PrayerRecord.find({ enrollmentId: enrollment._id, verification: 'VERIFIED' }).lean(),
    QazaRecord.find({ enrollmentId: enrollment._id, status: { $ne: 'VOIDED' } }).lean(),
  ]);
  const days = evaluateDays({
    from: enrollment.enrolledOn, to: cycle.endDate, today: todayIn(config.TIME_ZONE, now),
    records, qazas,
  });
  return { cycle, records, qazas, days };
}

export async function progressOf(enrollment, config, now) {
  const { cycle, records, qazas, days } = await daysOf(enrollment, config, now);
  const countQaza = (status) => qazas.filter((q) => q.status === status).length;
  return {
    cycle: { id: cycle._id, number: cycle.number, startDate: cycle.startDate, endDate: cycle.endDate },
    counts: prayerCounts(records),
    metrics: rankingMetrics(records, await rulesVersionOf(cycle, todayIn(config.TIME_ZONE, now))),
    streak: streakOf(days),
    qaza: { due: countQaza('DUE'), pending: countQaza('COMPLETION_PENDING'), completed: countQaza('COMPLETED') },
  };
}

const datesIn = (m) => Array.from({ length: MILESTONE_DAYS }, (_, i) => addDays(m.firstDate, i));

/** Saves new milestones, and revokes or restores old ones after corrections. Safe to repeat. */
export async function syncMilestones(enrollment, config, now) {
  const { days } = await daysOf(enrollment, config, now);
  const complete = new Set(days.filter((d) => d.status === 'COMPLETE').map((d) => d.date));
  const saved = await Milestone.find({ enrollmentId: enrollment._id });
  for (const m of saved) {
    const status = datesIn(m).every((d) => complete.has(d)) ? 'EARNED' : 'REVOKED';
    if (status !== m.status) await Milestone.updateOne({ _id: m._id }, { status });
  }
  const found = newMilestones(days, new Set(saved.flatMap(datesIn)));
  for (const m of found) {
    await Milestone.updateOne({ enrollmentId: enrollment._id, firstDate: m.firstDate }, { $setOnInsert: m }, { upsert: true });
  }
  return Milestone.find({ enrollmentId: enrollment._id, status: 'EARNED', shownAt: null }).sort({ firstDate: 1 }).lean();
}

/** The whole cycle's ranking under its own rules version, always calculated and never stored until finalized. */
export async function rankCycle(cycleId, version) {
  if (version == null) throw new Error('A ranking needs its cycle\'s rules version');
  const enrollments = await Enrollment.find({ cycleId }).lean();
  const [participants, records] = await Promise.all([
    Participant.find({ _id: { $in: enrollments.map((e) => e.participantId) } }).lean(),
    PrayerRecord.find({ enrollmentId: { $in: enrollments.map((e) => e._id) }, verification: 'VERIFIED' })
      .select('enrollmentId date prayer kind location congregation verification').lean(),
  ]);
  const names = new Map(participants.map((p) => [String(p._id), p]));
  const byEnrollment = Map.groupBy(records, (r) => String(r.enrollmentId));
  // An enrollment whose participant is gone has no one to rank.
  const ranked = enrollments.filter((e) => names.has(String(e.participantId)));
  return denseRank(ranked.map((e) => {
    const person = names.get(String(e.participantId));
    return {
      enrollmentId: String(e._id), participantId: String(e.participantId), code: person.code, displayName: person.displayName,
      ...rankingMetrics(byEnrollment.get(String(e._id)) ?? [], version),
    };
  }), version);
}

/** The ranking of a cycle not yet finalized. */
export const liveRanking = async (cycle, today) => rankCycle(cycle._id, await rulesVersionOf(cycle, today));

/** Only the first three ranks, however many people share them. People with no points are left out. */
export const topThree = (entries) => entries.filter((e) => e.rank <= 3 && e.onTimeMosqueCount > 0);

/**
 * What other people may be told: a rank and an approved nickname or neutral code. Never a real name,
 * login code or figure. Read fresh, so withdrawn consent or deletion hides someone at once.
 */
export async function publicEntries(entries) {
  const visible = { _id: { $in: entries.map((e) => e.participantId) }, archivedAt: null, consentStatus: 'GRANTED' };
  const people = await Participant.find(visible).select('publicName publicCode').lean();
  const labels = new Map(people.map((p) => [String(p._id), p.publicName ?? p.publicCode]));
  return entries.filter((e) => labels.has(e.participantId)).map((e) => ({ ...e, label: labels.get(e.participantId) }));
}
