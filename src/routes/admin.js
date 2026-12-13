import { Router } from 'express';
import { AttendanceRequest, AuditLog, ConsentRecord, Cycle, Enrollment, Participant, PrayerRecord, RankingSnapshot, Review, Series } from '../models/index.js';
import { allow, body, idParam } from '../middleware/index.js';
import { todayIn } from '../domain/dates.js';
import { badRequest, conflict, notFound, unprocessable } from '../errors.js';
import { withLinks } from '../domain/links.js';
import { audit, inTx } from '../services/audit.js';
import { authorizeMentor, changeAccess, listMentors } from '../services/mentors.js';
import { createSeries, pauseNext, resume } from '../services/cycles.js';
import { mailMentor } from '../services/passwords.js';
import { sendTestEmail } from '../services/mail.js';
import { prayerLocation, setPrayerLocation, timesOn } from '../services/prayerTimes.js';
import { enrollExisting, recordConsent, setPublicName } from '../services/participants.js';
import { correct } from '../services/attendance.js';
import { liveRanking, publicEntries } from '../services/progress.js';
import { ensureSnapshot, finalize, privateCsv, shareableCsv, withAwards } from '../services/results.js';
import * as deletion from '../services/deletion.js';
import { ok, paging } from './http.js';
import { schemas } from './schemas.js';

async function need(model, filter) {
  const doc = await model.findOne(filter);
  if (!doc) throw notFound();
  return doc;
}

async function resultOf(cycle, today) {
  if (!cycle.finalizedAt) return liveRanking(cycle, today);
  return (await RankingSnapshot.findOne({ cycleId: cycle._id }).lean() ?? await ensureSnapshot(cycle)).entries;
}

function mentorRoutes(r, admin, config, auth) {
  r.get('/mentors', admin, async (req, res) => {
    const { limit, page, skip } = paging(req.query);
    const { list, total } = await listMentors({ skip, limit });
    ok(res, list, { total, page, limit });
  });
  r.post('/mentors', admin, body(schemas.mentor), async (req, res) => {
    const user = await authorizeMentor(req.user, req.body);
    // They are authorized either way. If the email fails, the Admin is told and can send it again.
    const emailSent = await mailMentor(req.user, user.id, 'WELCOME', auth, config).then(() => true, () => false);
    ok(res, { id: user.id, emailSent });
  });
  r.post('/mentors/:id/welcome', admin, async (req, res) => { await mailMentor(req.user, req.params.id, 'WELCOME', auth, config); ok(res); });
  r.post('/mentors/:id/password', admin, async (req, res) => { await mailMentor(req.user, req.params.id, 'RESET', auth, config); ok(res); });
  r.get('/prayer-location', admin, async (_req, res) => {
    const today = todayIn(config.TIME_ZONE);
    const times = await timesOn(today, config);
    ok(res, { location: await prayerLocation(config), today, times: times && { ...times, at: undefined } });
  });
  r.put('/prayer-location', admin, body(schemas.prayerLocation), async (req, res) => {
    await setPrayerLocation(req.user, req.body, config);
    ok(res);
  });
  r.post('/test-email', admin, async (req, res) => { await sendTestEmail(config, req.user.email); ok(res, { to: req.user.email }); });
  r.post('/mentors/:id/revoke', admin, body(schemas.revoke), async (req, res) => {
    await changeAccess(req.user, req.params.id, 'REVOKE', req.body.reason);
    ok(res);
  });
  r.get('/mentors/:id/history', admin, async (req, res) => {
    const { limit, page, skip } = paging(req.query);
    const filter = { targetId: req.params.id };
    const [list, total] = await Promise.all([
      AuditLog.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).populate('actorId', 'name').lean(),
      AuditLog.countDocuments(filter),
    ]);
    ok(res, list, { total, page, limit });
  });
  r.post('/mentors/:id/suspend', admin, body(schemas.suspend), async (req, res) => {
    await changeAccess(req.user, req.params.id, req.body.suspended ? 'SUSPEND' : 'RESTORE');
    ok(res);
  });
}

function cycleRoutes(r, admin, config) {
  r.post('/series', admin, body(schemas.series), async (req, res) => {
    if (req.body.startDate < todayIn(config.TIME_ZONE)) throw unprocessable('START_DATE_IN_PAST');
    ok(res, (await createSeries(req.user, req.body, config.TIME_ZONE)).cycle);
  });
  r.post('/series/pause', admin, async (req, res) => { await pauseNext(req.user, await need(Series, {})); ok(res); });
  r.post('/series/resume', admin, body(schemas.resume), async (req, res) => {
    const series = await need(Series, {});
    if (!series.pauseNext) throw conflict('NOT_PAUSED');
    await resume(req.user, series, req.body.startDate);
    ok(res);
  });
  // Awards may change until results are final, then never; every change is recorded with both lists.
  r.put('/cycles/:id/awards', admin, body(schemas.awards), async (req, res) => {
    const cycle = await need(Cycle, { _id: req.params.id });
    const { awards } = req.body;
    await inTx(async (session) => {
      // Matching on finalizedAt means a change racing with finalizing is refused, never lost.
      const saved = await Cycle.updateOne({ _id: cycle._id, finalizedAt: null }, { awards }, { session });
      if (saved.matchedCount !== 1) throw unprocessable('CYCLE_FINALIZED');
      await audit(req.user, 'AWARDS_CHANGED', { cycleId: cycle._id, details: { before: cycle.awards.map(({ rank, title }) => ({ rank, title })), after: awards } }, session);
    });
    ok(res);
  });
  r.get('/cycles/:id/ranking', admin, async (req, res) => {
    const cycle = await need(Cycle, { _id: req.params.id });
    ok(res, withAwards(await resultOf(cycle, todayIn(config.TIME_ZONE)), cycle.awards), { final: Boolean(cycle.finalizedAt) });
  });
  r.post('/cycles/:id/finalize', admin, async (req, res) => {
    await finalize(req.user, await need(Cycle, { _id: req.params.id }), config);
    ok(res);
  });
  r.get('/cycles/:id/results.csv', admin, async (req, res) => {
    const cycle = await need(Cycle, { _id: req.params.id });
    if (!cycle.finalizedAt) throw conflict('NOT_FINALIZED');
    const withNames = req.query.names === 'true'; // real names only when asked for
    const entries = withAwards(await resultOf(cycle, todayIn(config.TIME_ZONE)), cycle.awards);
    const csv = withNames ? privateCsv(entries) : shareableCsv(await publicEntries(entries));
    await audit(req.user, 'RESULTS_EXPORTED', { cycleId: cycle._id, details: { withNames } });
    res.attachment(`salah40-cycle-${cycle.number}${withNames ? '-private' : ''}.csv`).type('text/csv').send(csv);
  });
}

function oversightRoutes(r, admin) {
  r.get('/cycles/:id/spot-check', admin, async (req, res) => {
    const enrollmentId = { $in: await Enrollment.distinct('_id', { cycleId: req.params.id }) };
    const sample = await PrayerRecord.aggregate([{ $match: { enrollmentId, verification: 'VERIFIED' } }, { $sample: { size: 10 } }, { $project: { history: 0 } }]);
    await audit(req.user, 'SPOT_CHECK_VIEWED', { cycleId: req.params.id });
    ok(res, sample);
  });
  r.post('/records/:id/flag', admin, body(schemas.flag), async (req, res) => {
    const record = await need(PrayerRecord, { _id: req.params.id, verification: 'VERIFIED' });
    const { cycleId, closedAt } = await need(Enrollment, { _id: record.enrollmentId });
    if (closedAt) throw unprocessable('CYCLE_FINALIZED');
    const review = await Review.create({ recordId: record._id, cycleId, kind: 'FLAG', flagReason: req.body.reason });
    await audit(req.user, 'RECORD_FLAGGED', { targetId: record.id, cycleId, reason: req.body.reason });
    ok(res, { id: review.id });
  });
  r.get('/reviews', admin, async (req, res) => {
    const { limit, skip } = paging(req.query);
    const open = await Review.find({ status: 'OPEN' }).sort({ createdAt: 1 }).skip(skip).limit(limit).populate('recordId', '-history').lean();
    ok(res, withLinks(open, 'recordId'));
  });
  /** What waits for somebody: children's submissions for their mentors, and flagged records for the Admin. */
  r.get('/waiting', admin, async (_req, res) => {
    const [requests, reviews] = await Promise.all([AttendanceRequest.countDocuments({ status: 'PENDING' }), Review.countDocuments({ status: 'OPEN' })]);
    ok(res, { requests, reviews });
  });
  r.post('/reviews/:id/decide', admin, body(schemas.decide), async (req, res) => {
    const { outcome, reason } = req.body;
    const review = await Review.findOneAndUpdate({ _id: req.params.id, status: 'OPEN' },
      { status: 'DECIDED', outcome, decisionReason: reason, decidedBy: req.user._id });
    if (!review) throw conflict('ALREADY_REVIEWED');
    await audit(req.user, 'REVIEW_DECIDED', { targetId: String(review.recordId), cycleId: review.cycleId, reason, details: { outcome } });
    ok(res);
  });
  r.post('/records/:id/correct', admin, body(schemas.correct), async (req, res) => {
    await correct(req.user, req.params.id, req.body);
    ok(res);
  });
  r.get('/audit', admin, async (req, res) => {
    const { limit, page, skip } = paging(req.query);
    const filter = auditFilter(req.query);
    const [list, total] = await Promise.all([
      AuditLog.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Object.keys(filter).length > 0 ? AuditLog.countDocuments(filter) : AuditLog.estimatedDocumentCount(),
    ]);
    ok(res, list, { total, page, limit });
  });
}

const AUDIT_ROLES = ['ADMIN', 'MENTOR', 'PARTICIPANT', 'SYSTEM'];
const AUDIT_OUTCOMES = ['OK', 'REFUSED'];

/** Narrows the audit log by action, by who acted, or by outcome. Anything else is refused. */
function auditFilter({ action, actorRole, outcome }) {
  const filter = {};
  if (action !== undefined) {
    if (!/^[A-Z_]{1,60}$/.test(String(action))) throw badRequest('INVALID_INPUT', ['action']);
    filter.action = String(action);
  }
  if (actorRole !== undefined) {
    if (!AUDIT_ROLES.includes(actorRole)) throw badRequest('INVALID_INPUT', ['actorRole']);
    filter.actorRole = actorRole;
  }
  if (outcome !== undefined) {
    if (!AUDIT_OUTCOMES.includes(outcome)) throw badRequest('INVALID_INPUT', ['outcome']);
    filter.outcome = outcome;
  }
  return filter;
}

function participantRoutes(r, admin, config) {
  r.get('/participants/:id/consent', admin, async (req, res) => ok(res, await ConsentRecord.find({ participantId: req.params.id }).sort({ createdAt: 1 }).lean()));
  r.post('/participants/:id/consent', admin, body(schemas.consent), async (req, res) => { await recordConsent(req.user, req.params.id, req.body, config); ok(res); });
  r.put('/participants/:id/public-name', admin, body(schemas.publicName), async (req, res) => { await setPublicName(req.user, req.params.id, req.body.publicName); ok(res); });
  r.post('/enrollments', admin, body(schemas.enroll), async (req, res) => ok(res, await enrollExisting(req.user, req.body, config)));
  // Deletion: preview, confirmation 1, confirmation 2
  r.post('/participants/:id/deletion', admin, async (req, res) => ok(res, await deletion.preview(req.user, req.params.id)));
  r.post('/deletions/:id/acknowledge', admin, async (req, res) => { await deletion.acknowledge(req.user, req.params.id); ok(res); });
  r.post('/deletions/:id/execute', admin, body(schemas.execute), async (req, res) => { await deletion.execute(req.user, req.params.id, req.body); ok(res); });
  r.post('/participants/:id/restore', admin, body(schemas.restore), async (req, res) => { await deletion.restore(req.user, req.params.id, req.body.reason); ok(res); });
}

/** There is deliberately no route here that sets a rank, a score or a winner. */
export function adminRoutes(config, auth) {
  const r = Router();
  const admin = allow('ADMIN');
  r.param('id', idParam);
  mentorRoutes(r, admin, config, auth);
  cycleRoutes(r, admin, config);
  participantRoutes(r, admin, config);
  oversightRoutes(r, admin);
  return r;
}
