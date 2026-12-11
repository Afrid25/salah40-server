import { Router } from 'express';
import { AuditLog, ConsentRecord, Cycle, Enrollment, Participant, PrayerRecord, RankingSnapshot, Review, Series, User } from '../models/index.js';
import { allow, body, idParam, limiter } from '../middleware/index.js';
import { cycleState, todayIn } from '../domain/dates.js';
import { conflict, notFound, unprocessable } from '../errors.js';
import { audit } from '../services/audit.js';
import { approveMfaRecovery, issueActivationCode } from '../services/auth.js';
import { authorizeMentor, changeAccess, listMentors, resendInvite } from '../services/mentors.js';
import { createSeries, pauseNext, resume } from '../services/cycles.js';
import { enrollExisting, reassign, recordConsent, setPublicName } from '../services/participants.js';
import { correct } from '../services/attendance.js';
import { publicEntries, rankCycle } from '../services/progress.js';
import { ensureSnapshot, finalize, privateCsv, shareableCsv, withAwards } from '../services/results.js';
import * as deletion from '../services/deletion.js';
import { ok, paging } from './http.js';
import { schemas } from './schemas.js';

async function need(model, filter) {
  const doc = await model.findOne(filter);
  if (!doc) throw notFound();
  return doc;
}

async function resultOf(cycle) {
  if (!cycle.finalizedAt) return rankCycle(cycle._id);
  return (await RankingSnapshot.findOne({ cycleId: cycle._id }).lean() ?? await ensureSnapshot(cycle)).entries;
}

function mentorRoutes(r, admin, config, mailer) {
  const sensitive = limiter(config.AUTH_RATE_LIMIT, 15 * 60_000);
  const sendInvite = (user, token) => mailer.send({
    to: user.loginId,
    subject: 'Salah40 — আমন্ত্রণ / Invitation',
    text: `অ্যাকাউন্ট চালু করতে এই লিংক খুলুন / Open this link to verify your email:\n${config.APP_ORIGIN}/accept-invite#${token}\n\n২৪ ঘণ্টা কার্যকর / Valid for 24 hours.`,
  });
  r.get('/mentors', admin, async (req, res) => {
    const { limit, page, skip } = paging(req.query);
    const { list, total } = await listMentors({ skip, limit });
    ok(res, list, { total, page, limit });
  });
  r.post('/mentors', admin, body(schemas.mentor), async (req, res) => {
    const { user, token } = await authorizeMentor(req.user, req.body);
    await sendInvite(user, token);
    ok(res, { id: user.id });
  });
  r.post('/mentors/:id/invite', admin, async (req, res) => {
    const { user, token } = await resendInvite(req.user, req.params.id);
    await sendInvite(user, token);
    ok(res);
  });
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
  // Identity is checked in person; a fresh Admin code and the mentor's own email and password are needed too.
  r.post('/mentors/:id/mfa-recovery', sensitive, admin, body(schemas.approveRecovery), async (req, res) => {
    const mentor = await need(User, { _id: req.params.id, role: 'MENTOR' });
    const token = await approveMfaRecovery(req.user, mentor, req.body, config.ENCRYPTION_KEY);
    await mailer.send({
      to: mentor.loginId, subject: 'Salah40 — অথেনটিকেটর / Authenticator',
      text: `নতুন অথেনটিকেটর যোগ করতে এই লিংক খুলুন (২৪ ঘণ্টা কার্যকর)। আপনি না চাইলে অ্যাডমিনকে জানান।\nOpen this link to set up a new authenticator. Valid for 24 hours. If you did not ask, tell the Admin.\n${config.APP_ORIGIN}/recover#${token}`,
    });
    ok(res);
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
  // Awards of a started cycle are fixed, so a change can never favour someone.
  r.put('/cycles/:id/awards', admin, body(schemas.awards), async (req, res) => {
    const cycle = await need(Cycle, { _id: req.params.id });
    if (cycleState(cycle, todayIn(config.TIME_ZONE)) !== 'SCHEDULED') throw unprocessable('CYCLE_STARTED');
    await Cycle.updateOne({ _id: cycle._id }, { awards: req.body.awards });
    await audit(req.user, 'AWARDS_CHANGED', { cycleId: cycle._id });
    ok(res);
  });
  r.get('/cycles/:id/ranking', admin, async (req, res) => {
    const cycle = await need(Cycle, { _id: req.params.id });
    ok(res, withAwards(await resultOf(cycle), cycle.awards), { final: Boolean(cycle.finalizedAt) });
  });
  r.post('/cycles/:id/finalize', admin, async (req, res) => {
    await finalize(req.user, await need(Cycle, { _id: req.params.id }), config);
    ok(res);
  });
  r.get('/cycles/:id/results.csv', admin, async (req, res) => {
    const cycle = await need(Cycle, { _id: req.params.id });
    if (!cycle.finalizedAt) throw conflict('NOT_FINALIZED');
    const withNames = req.query.names === 'true'; // real names only when asked for
    const entries = withAwards(await resultOf(cycle), cycle.awards);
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
    ok(res, await Review.find({ status: 'OPEN' }).sort({ createdAt: 1 }).skip(skip).limit(limit).populate('recordId', '-history').lean());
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
    const [list, total] = await Promise.all([AuditLog.find().sort({ createdAt: -1 }).skip(skip).limit(limit).lean(), AuditLog.estimatedDocumentCount()]);
    ok(res, list, { total, page, limit });
  });
}

function participantRoutes(r, admin, config) {
  r.post('/participants/:id/code', admin, async (req, res) => {
    const participant = await need(Participant, { _id: req.params.id, archivedAt: null });
    ok(res, { participantCode: participant.code, code: await issueActivationCode(req.user, participant) });
  });
  r.get('/participants/:id/consent', admin, async (req, res) => ok(res, await ConsentRecord.find({ participantId: req.params.id }).sort({ createdAt: 1 }).lean()));
  r.post('/participants/:id/consent', admin, body(schemas.consent), async (req, res) => { await recordConsent(req.user, req.params.id, req.body, config); ok(res); });
  r.put('/participants/:id/public-name', admin, body(schemas.publicName), async (req, res) => { await setPublicName(req.user, req.params.id, req.body.publicName); ok(res); });
  r.post('/enrollments', admin, body(schemas.enroll), async (req, res) => ok(res, await enrollExisting(req.user, req.body, config)));
  r.patch('/enrollments/:id/mentor', admin, body(schemas.reassign), async (req, res) => {
    await reassign(req.user, await need(Enrollment, { _id: req.params.id }), req.body.mentorId);
    ok(res);
  });
  // Deletion: preview, confirmation 1, confirmation 2
  r.post('/participants/:id/deletion', admin, async (req, res) => ok(res, await deletion.preview(req.user, req.params.id)));
  r.post('/deletions/:id/acknowledge', admin, async (req, res) => { await deletion.acknowledge(req.user, req.params.id); ok(res); });
  r.post('/deletions/:id/execute', admin, body(schemas.execute), async (req, res) => { await deletion.execute(req.user, req.params.id, req.body); ok(res); });
  r.post('/participants/:id/restore', admin, body(schemas.restore), async (req, res) => { await deletion.restore(req.user, req.params.id, req.body.reason); ok(res); });
}

/** There is deliberately no route here that sets a rank, a score or a winner. */
export function adminRoutes(config, mailer) {
  const r = Router();
  const admin = allow('ADMIN');
  r.param('id', idParam);
  mentorRoutes(r, admin, config, mailer);
  cycleRoutes(r, admin, config);
  participantRoutes(r, admin, config);
  oversightRoutes(r, admin);
  return r;
}
