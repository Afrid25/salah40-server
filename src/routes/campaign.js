import { Router } from 'express';
import { AttendanceRequest, Cycle, Enrollment, Milestone, Participant, PersonalPrayer, PrayerRecord, QazaRecord, RankingSnapshot, Series } from '../models/index.js';
import { allow, body, idParam } from '../middleware/index.js';
import { cycleState, isDate, todayIn } from '../domain/dates.js';
import { badRequest, notFound, unprocessable } from '../errors.js';
import { createParticipant, enrollmentInScope, rename } from '../services/participants.js';
import { childUsername, createChildLogin, resetChildPassword } from '../services/childLogins.js';
import { completeQaza, review, reviewQaza, submit } from '../services/attendance.js';
import { progressOf, publicEntries, rankCycle, syncMilestones, topThree } from '../services/progress.js';
import { audit } from '../services/audit.js';
import { ok, paging } from './http.js';
import { schemas } from './schemas.js';

const CACHE_MS = 60_000;
const people = allow('ADMIN', 'MENTOR', 'PARTICIPANT');
const submitters = allow('MENTOR', 'PARTICIPANT');

function cycleRoutes(r, config) {
  r.get('/cycles', people, async (_req, res) => {
    const today = todayIn(config.TIME_ZONE);
    const [series, cycles] = await Promise.all([Series.findOne().lean(), Cycle.find().sort({ startDate: -1 }).limit(50).lean()]);
    ok(res, { today, series, cycles: cycles.map((c) => ({ ...c, state: cycleState(c, today) })) });
  });

  // Ranking everyone is heavy, so the top three are reused for a minute.
  const cache = new Map();
  async function cachedTop(cycleId) {
    const hit = cache.get(cycleId);
    if (hit && hit.until > Date.now()) return hit.value;
    const snapshot = await RankingSnapshot.findOne({ cycleId }).lean();
    const value = topThree(snapshot?.entries ?? await rankCycle(cycleId)).map(({ rank, participantId }) => ({ rank, participantId }));
    cache.set(cycleId, { value, until: Date.now() + CACHE_MS });
    return value;
  }
  r.get('/cycles/:id/top', people, async (req, res) => {
    const { role, participantId, _id } = req.user;
    const own = { PARTICIPANT: { participantId }, MENTOR: { mentorId: _id }, ADMIN: {} }[role];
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

  /** Admin: everyone. Mentor: assigned only. Participant: self only. */
  r.get('/enrollments', people, async (req, res) => {
    const { limit, page, skip } = paging(req.query);
    const { cycleId } = req.query;
    if (cycleId !== undefined && !/^[0-9a-f]{24}$/i.test(String(cycleId))) throw badRequest('INVALID_INPUT');
    const scope = { ADMIN: {}, MENTOR: { mentorId: req.user._id }, PARTICIPANT: { participantId: req.user.participantId } }[req.user.role];
    const filter = { ...scope, ...(cycleId && { cycleId: String(cycleId) }) };
    const [list, total] = await Promise.all([
      Enrollment.find(filter).sort({ _id: -1 }).skip(skip).limit(limit).select('-writes').populate('participantId', 'code displayName archivedAt consentStatus publicName publicCode').lean(),
      Enrollment.countDocuments(filter),
    ]);
    ok(res, list, { total, page, limit });
  });

  const scoped = (req) => enrollmentInScope(req.user, req.params.id);
  r.get('/enrollments/:id/progress', people, async (req, res) => {
    const enrollment = await scoped(req);
    const person = await Participant.findById(enrollment.participantId).select('displayName code').lean();
    ok(res, { person, ...(await progressOf(enrollment, config)) });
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
      PrayerRecord.find({ ...filter, verification: 'VERIFIED' }).select('date prayer kind location congregation source late submittedOn').lean(),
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
    ok(res, await QazaRecord.find({ enrollmentId: enrollment._id, status: { $ne: 'VOIDED' } }).sort({ originalDate: -1 }).lean());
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

/** A child's username and password, kept by the mentor they have now. No answer ever holds a password. */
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
  r.get('/requests', allow('MENTOR'), async (req, res) => {
    const { limit, skip } = paging(req.query);
    const enrollmentId = { $in: await Enrollment.distinct('_id', { mentorId: req.user._id }) };
    const list = await AttendanceRequest.find({ enrollmentId, status: 'PENDING' }).sort({ createdAt: 1 }).skip(skip).limit(limit)
      .populate({ path: 'enrollmentId', select: 'participantId', populate: { path: 'participantId', select: 'displayName code' } }).lean();
    ok(res, list);
  });
  r.post('/requests/:id/review', allow('MENTOR'), body(schemas.review), async (req, res) => {
    const done = await review(req.user, req.params.id, req.body.decision, req.body.reason, config);
    ok(res, { status: done.status });
  });
}

/** Personal trackers: separate data, no enrollment, no ranking. */
function trackerRoutes(r, config) {
  r.get('/tracker/prayers', allow('TRACKER'), async (req, res) => {
    const { limit, page, skip } = paging(req.query);
    const filter = { userId: req.user._id };
    const [list, all] = await Promise.all([
      PersonalPrayer.find(filter).sort({ date: -1 }).skip(skip).limit(limit).lean(),
      PersonalPrayer.aggregate([{ $match: filter }, { $group: { _id: '$location', n: { $sum: 1 } } }]),
    ]);
    const { MOSQUE: mosque = 0, HOME: home = 0 } = Object.fromEntries(all.map((x) => [x._id, x.n]));
    ok(res, { today: todayIn(config.TIME_ZONE), prayers: list, counts: { mosque, home, total: mosque + home } }, { page, limit });
  });
  r.put('/tracker/prayers', allow('TRACKER'), body(schemas.personal), async (req, res) => {
    const { date, prayer, location, congregation } = req.body;
    if (date > todayIn(config.TIME_ZONE)) throw unprocessable('DATE_NOT_ALLOWED');
    await PersonalPrayer.updateOne({ userId: req.user._id, date, prayer }, { location, congregation }, { upsert: true });
    ok(res);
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
  trackerRoutes(r, config);
  return r;
}
