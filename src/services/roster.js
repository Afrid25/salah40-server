import { AttendanceRequest, Cycle, Enrollment, Participant, PrayerRecord, QazaRecord, User } from '../models/index.js';
import { PRAYERS, accountTypeFor } from '../domain/rules.js';
import { cycleState, todayIn } from '../domain/dates.js';
import { notFound } from '../errors.js';

const key = (id) => String(id);
const byKey = (list, field) => Map.groupBy(list, (item) => key(item[field]));
const strip = (list = []) => list.map(({ enrollmentId: _e, _id, ...rest }) => rest);

/** The day the list shows: today, or the last day once the cycle is over. */
const shownDay = (cycle, today) => (today < cycle.endDate ? today : cycle.endDate);

/** One field of each user, by id. A password is never read. */
async function fieldOf(userIds, field) {
  const users = await User.find({ _id: { $in: userIds } }).select(field).lean();
  return new Map(users.map((u) => [key(u._id), u[field] ?? null]));
}

/** One day's verified records, waiting submissions and Qaza, in the shape the attendance route uses. */
async function dayOf(enrollmentIds, date) {
  const filter = { enrollmentId: { $in: enrollmentIds } };
  const [records, pending, qazas] = await Promise.all([
    PrayerRecord.find({ ...filter, date, verification: 'VERIFIED' }).select('enrollmentId prayer kind').lean(),
    AttendanceRequest.find({ ...filter, date, status: 'PENDING' }).select('enrollmentId prayer').lean(),
    QazaRecord.find({ ...filter, originalDate: date, status: { $ne: 'VOIDED' } }).select('enrollmentId prayer status').lean(),
  ]);
  const groups = [byKey(records, 'enrollmentId'), byKey(pending, 'enrollmentId'), byKey(qazas, 'enrollmentId')];
  return (id) => {
    const [r, p, q] = groups.map((g) => g.get(key(id)));
    return { records: strip(r), pending: strip(p), qazas: strip(q) };
  };
}

const earliest = (dates) => dates.filter(Boolean).sort()[0] ?? null;

/**
 * What waits for a mentor, over the whole cycle. A Qaza completion waits too; its date is the day it
 * was sent. allVerified needs nothing waiting and at least one verified record.
 */
async function reviewsOf(enrollmentIds) {
  const filter = { enrollmentId: { $in: enrollmentIds } };
  const [requests, qazas, verified] = await Promise.all([
    AttendanceRequest.find({ ...filter, status: 'PENDING' }).select('enrollmentId date kind late').lean(),
    QazaRecord.find({ ...filter, status: 'COMPLETION_PENDING' }).select('enrollmentId submittedOn').lean(),
    PrayerRecord.distinct('enrollmentId', { ...filter, verification: 'VERIFIED' }),
  ]);
  const [r, q] = [byKey(requests, 'enrollmentId'), byKey(qazas, 'enrollmentId')];
  const hasVerified = new Set(verified.map(key));
  return (id) => {
    const asks = r.get(key(id)) ?? [];
    const completions = q.get(key(id)) ?? [];
    return {
      pendingCount: asks.length,
      pendingQazaCount: completions.length,
      oldestPendingDate: earliest([...asks.map((a) => a.date), ...completions.map((c) => c.submittedOn)]),
      hasLate: asks.some((a) => a.late),
      hasQaza: completions.length > 0 || asks.some((a) => a.kind === 'QAZA'),
      allVerified: asks.length + completions.length === 0 && hasVerified.has(key(id)),
    };
  };
}

/** How many participants in the cycle have anything waiting: the number on the Verify tab. */
async function waitingIn(enrollmentId) {
  const [asks, completions] = await Promise.all([
    AttendanceRequest.distinct('enrollmentId', { status: 'PENDING', enrollmentId }),
    QazaRecord.distinct('enrollmentId', { status: 'COMPLETION_PENDING', enrollmentId }),
  ]);
  return new Set([...asks, ...completions].map(key)).size;
}

/**
 * Per prayer on one day: verified records at the mosque in congregation, and submissions still waiting.
 * One aggregation on each collection, both on indexed fields (enrollmentId with date, or status).
 */
async function prayerCounts(enrollmentId, date) {
  const count = (model, match) => model.aggregate([{ $match: { enrollmentId, date, ...match } }, { $group: { _id: '$prayer', n: { $sum: 1 } } }]);
  const [done, asked] = await Promise.all([
    count(PrayerRecord, { verification: 'VERIFIED', kind: 'ON_TIME', location: 'MOSQUE', congregation: true }),
    count(AttendanceRequest, { status: 'PENDING' }),
  ]);
  const of = (rows, prayer) => rows.find((r) => r._id === prayer)?.n ?? 0;
  return Object.fromEntries(PRAYERS.map((p) => [p, { mosque: of(done, p), pending: of(asked, p) }]));
}

/**
 * Everyone enrolled in one cycle, for any active mentor (owner decision, 2026-12-12), each with what
 * the lists need: who added them, whether they have a login, whether they are of campaign age, one
 * day's prayers and what waits for review. Read only; never a password or a birth date.
 * With an enrollment id instead of a cycle, the same for that one participant, in their cycle.
 * For a whole cycle, `prayers` also counts each prayer of the day shown; `total` is how many are enrolled.
 */
export async function rosterOf({ cycleId, enrollmentId }, { skip, limit }, config, now) {
  const one = enrollmentId && await Enrollment.findById(enrollmentId).select('cycleId').lean();
  if (enrollmentId && !one) throw notFound();
  const cycle = await Cycle.findById(one ? one.cycleId : cycleId).lean();
  if (!cycle) throw notFound();
  const filter = { cycleId: cycle._id, ...(one && { _id: one._id }) };
  const date = shownDay(cycle, todayIn(config.TIME_ZONE, now));
  const inCycle = { $in: await Enrollment.distinct('_id', { cycleId: cycle._id }) };
  const [enrollments, total, waiting, prayers] = await Promise.all([
    Enrollment.find(filter).sort({ _id: -1 }).skip(skip).limit(limit).select('participantId mentorId').lean(),
    Enrollment.countDocuments(filter),
    waitingIn(inCycle),
    one ? undefined : prayerCounts(inCycle, date),
  ]);
  const people = await Participant.find({ _id: { $in: enrollments.map((e) => e.participantId) } })
    .select('displayName code archivedAt birthDate userId').lean();
  const ids = enrollments.map((e) => e._id);
  const [logins, adders, day, reviews] = await Promise.all([
    fieldOf(people.map((p) => p.userId).filter(Boolean), 'username'),
    fieldOf(enrollments.map((e) => e.mentorId), 'name'),
    dayOf(ids, date),
    reviewsOf(ids),
  ]);
  const person = new Map(people.map((p) => [key(p._id), p]));
  // An enrollment whose participant is gone cannot be shown or acted on.
  const list = enrollments.filter((e) => person.has(key(e.participantId))).map((e) => {
    const p = person.get(key(e.participantId));
    return {
      _id: e._id,
      participant: { displayName: p.displayName, code: p.code, archived: Boolean(p.archivedAt) },
      addedBy: adders.get(key(e.mentorId)) ?? null,
      eligible: accountTypeFor(p.birthDate, cycle.startDate) === 'CAMPAIGN',
      username: p.userId ? logins.get(key(p.userId)) ?? null : null,
      day: day(e._id),
      review: reviews(e._id),
    };
  });
  return { list, total, date, waiting, prayers };
}

/**
 * Today's attendance by prayer, for everyone signed in: how many of those enrolled were verified at the
 * mosque in congregation. Only totals, never names. Staff also see what still waits. It is for the cycle
 * running now, else the last one that ran.
 */
export async function todayCounts(config, isStaff, now) {
  const today = todayIn(config.TIME_ZONE, now);
  const cycles = await Cycle.find().sort({ startDate: -1 }).limit(50).lean();
  const state = (c) => cycleState(c, today);
  const cycle = cycles.find((c) => state(c) === 'ACTIVE') ?? cycles.find((c) => state(c) === 'ENDED') ?? cycles[0];
  if (!cycle) return null;
  const date = shownDay(cycle, today);
  const ids = await Enrollment.distinct('_id', { cycleId: cycle._id });
  const prayers = await prayerCounts({ $in: ids }, date);
  const shown = isStaff ? prayers : Object.fromEntries(Object.entries(prayers).map(([p, { mosque }]) => [p, { mosque }]));
  return { date, total: ids.length, prayers: shown };
}
