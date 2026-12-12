import { AttendanceRequest, Cycle, Enrollment, Participant, PrayerRecord, QazaRecord, User } from '../models/index.js';
import { accountTypeFor } from '../domain/rules.js';
import { todayIn } from '../domain/dates.js';
import { notFound } from '../errors.js';

const key = (id) => String(id);
const byKey = (list, field) => Map.groupBy(list, (item) => key(item[field]));

/** The day a mentor's list shows: today, or the last day once the cycle is over. */
const shownDay = (cycle, today) => (today < cycle.endDate ? today : cycle.endDate);

/** The latest enrollment of each participant, which decides who may see their login. */
async function latestMentors(participantIds) {
  const all = await Enrollment.find({ participantId: { $in: participantIds } }).sort({ _id: -1 }).select('participantId mentorId').lean();
  const latest = new Map();
  for (const e of all) if (!latest.has(key(e.participantId))) latest.set(key(e.participantId), e.mentorId);
  return latest;
}

/** Usernames by participant, only for children whose current mentor is asking. A password is never read. */
async function usernames(mentor, people) {
  const latest = await latestMentors(people.map((p) => p._id));
  const isCurrent = (p) => latest.get(key(p._id))?.equals(mentor._id);
  const userIds = people.filter((p) => p.userId && isCurrent(p)).map((p) => p.userId);
  const users = await User.find({ _id: { $in: userIds } }).select('username').lean();
  const names = new Map(users.map((u) => [key(u._id), u.username ?? null]));
  return (p) => {
    if (!isCurrent(p)) return undefined; // a mentor from an earlier cycle is not told
    return p.userId ? names.get(key(p.userId)) ?? null : null;
  };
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
  const strip = (list = []) => list.map(({ enrollmentId: _e, _id, ...rest }) => rest);
  return (id) => {
    const [r, p, q] = groups.map((g) => g.get(key(id)));
    return { records: strip(r), pending: strip(p), qazas: strip(q) };
  };
}

/**
 * A mentor's own participants in one cycle, each with what their list needs: whether they have a
 * login, whether they are of campaign age, and one day's prayers. Read only.
 */
export async function rosterOf(mentor, cycleId, { skip, limit }, config, now) {
  const cycle = await Cycle.findById(cycleId).lean();
  if (!cycle) throw notFound();
  const filter = { mentorId: mentor._id, cycleId: cycle._id };
  const [enrollments, total] = await Promise.all([
    Enrollment.find(filter).sort({ _id: -1 }).skip(skip).limit(limit).select('participantId').lean(),
    Enrollment.countDocuments(filter),
  ]);
  const people = await Participant.find({ _id: { $in: enrollments.map((e) => e.participantId) } })
    .select('displayName code consentStatus archivedAt birthDate userId').lean();
  const date = shownDay(cycle, todayIn(config.TIME_ZONE, now));
  const [usernameOf, day] = await Promise.all([usernames(mentor, people), dayOf(enrollments.map((e) => e._id), date)]);
  const person = new Map(people.map((p) => [key(p._id), p]));
  const list = enrollments.map((e) => {
    const p = person.get(key(e.participantId));
    return {
      _id: e._id,
      participant: { displayName: p.displayName, code: p.code, consentStatus: p.consentStatus, archived: Boolean(p.archivedAt) },
      eligible: accountTypeFor(p.birthDate, cycle.startDate) === 'CAMPAIGN',
      username: usernameOf(p),
      day: day(e._id),
    };
  });
  return { list, total, date };
}
