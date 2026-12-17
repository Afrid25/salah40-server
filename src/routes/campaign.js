import { Router } from 'express';
import { AttendanceRequest, Cycle, Enrollment, Milestone, Participant, PrayerRecord, QazaRecord, RankingSnapshot, Series, User } from '../models/index.js';
import { allow, body, idParam } from '../middleware/index.js';
import { cycleState, isDate, todayIn } from '../domain/dates.js';
import { badRequest, notFound, unprocessable } from '../errors.js';
import { withLinks } from '../domain/links.js';
import { createParticipant, enrollmentInScope, rename } from '../services/participants.js';
import { childUsername, createChildLogin, resetChildPassword } from '../services/childLogins.js';
import { approveDay, completeQaza, review, reviewQaza, submit, undo } from '../services/attendance.js';
import { liveRanking, progressOf, publicEntries, syncMilestones, topThree } from '../services/progress.js';
import { tryCatchUp } from '../services/daily.js';
import { rosterOf } from '../services/roster.js';
import { audit } from '../services/audit.js';
import { timesOn } from '../services/prayerTimes.js';
import { feedRoutes } from './feed.js';
import { weeklyReportRoutes } from './weeklyReports.js';
import { ok, paging } from './http.js';
import { schemas } from './schemas.js';

const people = allow('ADMIN', 'MENTOR', 'PARTICIPANT');
const submitters = allow('MENTOR', 'PARTICIPANT');
const isStaff = (user) => user.role !== 'PARTICIPANT';
/** Who recorded or verified something, by name, for mentors and the Admin. A child is shown none. */
const withNames = (query, user, fields) => (isStaff(user) ? query.populate(fields, 'name') : query);
/** Adds `addedBy`, the name of who added each child, and leaves `mentorId` an id. For staff only. */
async function withAdders(list) {
  const ids = [...new Set(list.map((e) => String(e.mentorId)))];
  const names = new Map((await User.find({ _id: { $in: ids } }).select('name').lean()).map((u) => [String(u._id), u.name]));
  return list.map((e) => ({ ...e, addedBy: names.get(String(e.mentorId)) ?? null }));
}

function cycleRoutes(r, config) {
  r.get('/cycles', people, async (_req, res) => {
    await tryCatchUp(config); // every visit starts here
    const today = todayIn(config.TIME_ZONE);
    const [series, cycles] = await Promise.all([Series.findOne().lean(), Cycle.find().sort({ startDate: -1 }).limit(50).lean()]);
    ok(res, { today, series, cycles: cycles.map((c) => ({ ...c, state: cycleState(c, today) })) });
  });

  // Ranking everyone is heavy, so the top three are reused for TOP_CACHE_SECONDS (5 minutes by default):
  // each running copy of the API keeps its own, and a shorter time would use up the free plan's CPU allowance.
  const cache = new Map();
  async function cachedTop(cycleId) {
    const hit = cache.get(cycleId);
    if (hit && hit.until > Date.now()) return hit.value;
    const snapshot = await RankingSnapshot.findOne({ cycleId }).lean();
    const cycle = snapshot ? null : await Cycle.findById(cycleId).lean();
    const entries = snapshot?.entries ?? (cycle ? await liveRanking(cycle, todayIn(config.TIME_ZONE)) : []);
    const value = topThree(entries).map(({ rank, participantId }) => ({ rank, participantId }));
    cache.set(cycleId, { value, until: Date.now() + config.TOP_CACHE_SECONDS * 1000 });
    return value;
  }
  r.get('/cycles/:id/top', people, async (req, res) => {
    const { role, participantId } = req.user;
    const own = role === 'PARTICIPANT' ? { participantId } : {};
    if (!await Enrollment.exists({ cycleId: req.params.id, ...own })) {
      if (role !== 'ADMIN') throw notFound();
    }
    const top = await publicEntries(await cachedTop(req.params.id));
    ok(res, top.map((e) => ({ rank: e.rank, label: e.label, mine: e.participantId === String(participantId) })));
  });
}

function enrollmentRoutes(r, config) {
  r.post('/participants', allow('ADMIN', 'MENTOR'), body(schemas.participant), async (req, res) => {
    const { participant, enrollment } = await createParticipant(req.user, req.body, config);
    ok(res, { id: participant.id, code: participant.code, enrollmentId: enrollment.id });
  });

  /** Admin and every active mentor: everyone (owner decision, 2026-12-12). Participant: self only. */
  r.get('/enrollments', people, async (req, res) => {
    const { limit, page, skip } = paging(req.query);
    const { cycleId } = req.query;
    if (cycleId !== undefined && !/^[0-9a-f]{24}$/i.test(String(cycleId))) throw badRequest('INVALID_INPUT');
    const scope = req.user.role === 'PARTICIPANT' ? { participantId: req.user.participantId } : {};
    const filter = { ...scope, ...(cycleId && { cycleId: String(cycleId) }) };
    const [list, total] = await Promise.all([
      Enrollment.find(filter).sort({ _id: -1 }).skip(skip).limit(limit).select('-writes').populate('participantId', 'code displayName archivedAt publicName publicCode').lean(),
      Enrollment.countDocuments(filter),
    ]);
    const complete = withLinks(list, 'participantId');
    ok(res, isStaff(req.user) ? await withAdders(complete) : complete, { total, page, limit });
  });

  const scoped = (req) => enrollmentInScope(req.user, req.params.id);
  r.get('/enrollments/:id/progress', people, async (req, res) => {
    const enrollment = await scoped(req);
    const person = await Participant.findById(enrollment.participantId).select('displayName code').lean();
    const adder = isStaff(req.user) && await User.findById(enrollment.mentorId).select('name').lean();
    ok(res, { person, ...(adder && { addedBy: adder.name }), ...(await progressOf(enrollment, config)) });
  });
  r.patch('/enrollments/:id/participant', allow('ADMIN', 'MENTOR'), body(schemas.rename), async (req, res) => {
    await rename(req.user, await scoped(req), req.body.displayName);
    ok(res);
  });
  r.get('/enrollments/:id/attendance', people, async (req, res) => {
    const enrollment = await scoped(req);
    const { from, to } = req.query;
    if (!isDate(from) || !isDate(to)) throw badRequest('INVALID_INPUT');
    const filter = { enrollmentId: enrollment._id, date: { $gte: from, $lte: to } };
    if (req.user.role === 'ADMIN') await audit(req.user, 'HISTORY_VIEWED', { targetId: enrollment.id, cycleId: enrollment.cycleId });
    const [records, pending] = await Promise.all([
      withNames(PrayerRecord.find({ ...filter, verification: 'VERIFIED' }).select('date prayer kind location congregation source late submittedOn submittedBy verifiedBy'), req.user, 'submittedBy verifiedBy').lean(),
      AttendanceRequest.find({ ...filter, status: 'PENDING' }).select('date prayer kind location congregation').lean(),
    ]);
    ok(res, { records, pending });
  });
  r.post('/enrollments/:id/attendance', submitters, body(schemas.attendance), async (req, res) => {
    const saved = await submit(req.user, await scoped(req), req.body, config);
    ok(res, { id: saved.id, status: saved.status, late: saved.late });
  });

  r.get('/enrollments/:id/qaza', people, async (req, res) => {
    const enrollment = await scoped(req);
    ok(res, await withNames(QazaRecord.find({ enrollmentId: enrollment._id, status: { $ne: 'VOIDED' } }).sort({ originalDate: -1 }), req.user, 'submittedBy verifiedBy').lean());
  });
  r.post('/enrollments/:id/qaza/:qazaId/complete', submitters, body(schemas.qazaComplete), async (req, res) => {
    const qaza = await completeQaza(req.user, await scoped(req), req.params.qazaId, req.body.completedOn, config);
    ok(res, { status: qaza.status });
  });
  r.post('/enrollments/:id/qaza/:qazaId/review', allow('MENTOR'), body(schemas.qazaReview), async (req, res) => {
    const qaza = await reviewQaza(req.user, await scoped(req), req.params.qazaId, req.body.accepted, config);
    ok(res, { status: qaza.status });
  });

  r.get('/enrollments/:id/milestones', allow('PARTICIPANT'), async (req, res) => ok(res, await syncMilestones(await scoped(req), config)));
  r.post('/enrollments/:id/milestones/seen', allow('PARTICIPANT'), async (req, res) => {
    const enrollment = await scoped(req);
    await Milestone.updateMany({ enrollmentId: enrollment._id, status: 'EARNED', shownAt: null }, { shownAt: new Date() });
    ok(res);
  });
}

/** A child's username and password, kept by any active mentor. No answer ever holds a password. */
function childLoginRoutes(r, config) {
  const mentor = allow('MENTOR');
  r.get('/enrollments/:id/login', mentor, async (req, res) => ok(res, { username: await childUsername(req.user, req.params.id) }));
  r.post('/enrollments/:id/login', mentor, body(schemas.childLogin), async (req, res) => {
    ok(res, await createChildLogin(req.user, req.params.id, req.body, config));
  });
  r.post('/enrollments/:id/login/password', mentor, body(schemas.childPassword), async (req, res) => {
    await resetChildPassword(req.user, req.params.id, req.body.password);
    ok(res);
  });
}

function requestRoutes(r, config) {
  /** Everything waiting, for any active mentor; with enrollmentId, one participant's. Oldest first. */
  r.get('/requests', allow('MENTOR'), async (req, res) => {
    const { limit, skip } = paging(req.query);
    const { enrollmentId } = req.query;
    if (enrollmentId !== undefined && !/^[0-9a-f]{24}$/i.test(String(enrollmentId))) throw badRequest('INVALID_INPUT');
    const filter = { status: 'PENDING', ...(enrollmentId && { enrollmentId: String(enrollmentId) }) };
    const list = await AttendanceRequest.find(filter).sort({ date: 1, createdAt: 1 }).skip(skip).limit(limit)
      .select('enrollmentId date prayer kind location congregation source late submittedOn submittedBy createdAt')
      .populate('submittedBy', 'name role')
      .populate({ path: 'enrollmentId', select: 'participantId', populate: { path: 'participantId', select: 'displayName code' } }).lean();
    ok(res, withLinks(list, 'enrollmentId.participantId'));
  });
  /** One participant's one day, accepted together. Each is still its own record and audit entry. */
  r.post('/enrollments/:id/requests/approve-day', allow('MENTOR'), body(schemas.approveDay), async (req, res) => {
    ok(res, await approveDay(req.user, await enrollmentInScope(req.user, req.params.id), req.body, config));
  });
  /** A mentor takes back their own quick record, within two minutes. */
  r.post('/requests/:id/undo', allow('MENTOR'), async (req, res) => {
    await undo(req.user, req.params.id);
    ok(res);
  });
  r.post('/requests/:id/review', allow('MENTOR'), body(schemas.review), async (req, res) => {
    const done = await review(req.user, req.params.id, req.body.decision, req.body.reason, config);
    ok(res, { status: done.status });
  });
}

/** Everyone in a cycle, for any active mentor, with one day and what waits for review. Read only. */
function rosterRoutes(r, config) {
  r.get('/roster', allow('MENTOR'), async (req, res) => {
    const isId = (v) => /^[0-9a-f]{24}$/i.test(String(v ?? ''));
    const { cycleId, enrollmentId } = req.query;
    if (enrollmentId === undefined ? !isId(cycleId) : !isId(enrollmentId) || cycleId !== undefined) throw badRequest('INVALID_INPUT');
    const { limit, page, skip } = paging(req.query);
    const which = enrollmentId === undefined ? { cycleId: String(cycleId) } : { enrollmentId: String(enrollmentId) };
    const { list, total, date, waiting, prayers } = await rosterOf(which, { skip, limit }, config);
    ok(res, list, { total, page, limit, date, waiting, ...(prayers && { prayers }) });
  });
}

/** When each prayer starts, on the mosque's clock. */
function prayerTimeRoutes(r, config) {
  r.get('/prayer-times', people, async (req, res) => {
    const date = req.query.date ?? todayIn(config.TIME_ZONE);
    if (typeof date !== 'string' || !isDate(date)) throw badRequest('INVALID_INPUT');
    const times = await timesOn(date, config);
    if (!times) throw unprocessable('PRAYER_LOCATION_MISSING');
    const { at, ...clock } = times;
    ok(res, { date, timeZone: config.TIME_ZONE, ...clock, at });
  });
}

export function campaignRoutes(config) {
  const r = Router();
  r.param('id', idParam);
  r.param('qazaId', idParam);
  cycleRoutes(r, config);
  enrollmentRoutes(r, config);
  childLoginRoutes(r, config);
  requestRoutes(r, config);
  rosterRoutes(r, config);
  r.use(feedRoutes(config));
  r.use(weeklyReportRoutes());
  prayerTimeRoutes(r, config);
  return r;
}
