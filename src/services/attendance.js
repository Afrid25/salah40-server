import { AttendanceRequest, Cycle, Enrollment, Participant, PrayerRecord, QazaRecord, User } from '../models/index.js';
import { cycleState, todayIn } from '../domain/dates.js';
import { conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { audit, inTx } from './audit.js';
import { assertStarted } from './prayerTimes.js';

async function assertOpen(enrollment, today, session = null) {
  const cycle = await Cycle.findById(enrollment.cycleId).session(session);
  // Entries after the last day stay open until finalized, pending OQ-11.
  if (!['ACTIVE', 'ENDED'].includes(cycleState(cycle, today))) throw unprocessable('CYCLE_CLOSED');
  return cycle;
}

/** Call inside every write: serializes writes and refuses finalized cycles. */
async function claim(enrollment, session) {
  const done = await Enrollment.updateOne({ _id: enrollment._id, closedAt: null }, { $inc: { writes: 1 } }, { session });
  if (done.modifiedCount !== 1) throw unprocessable('CYCLE_CLOSED');
}

async function assertNotArchived(enrollment) {
  if (!await Participant.exists({ _id: enrollment.participantId, archivedAt: null })) throw notFound();
}

/** The saved request this key already made, if any: a retry or a second click gets the first answer. */
async function earlier(user, enrollment, requestKey) {
  const repeat = await AttendanceRequest.findOne({ submittedBy: user._id, requestKey });
  if (repeat && !repeat.enrollmentId.equals(enrollment._id)) throw conflict('REQUEST_KEY_REUSED');
  return repeat;
}

/** A save that lost a race to the same key (a double click) answers with the one that won. */
const sameKeyWon = (user, enrollment, requestKey) => async (error) => {
  const isClash = error.code === 'SLOT_TAKEN' || error.code === 11000;
  const repeat = isClash && await earlier(user, enrollment, requestKey);
  if (repeat) return repeat;
  throw error;
};

/** A tap older than this is refused: the lock can no longer be judged fairly. */
export const TAP_TRUST_MS = 6 * 60 * 60 * 1000;
/** How far ahead of the server a phone's clock may run before its tap time is refused. */
export const TAP_SKEW_MS = 2 * 60 * 1000;

/**
 * When the lock is checked: the phone's tap time, so a tap made offline is judged by when it was made.
 * A tap up to 2 minutes ahead is clock skew and counts as now; further ahead, or over 6 hours old, is
 * refused. The day and the lock use the server's clock and TIME_ZONE, never the phone's.
 */
export function lockTime(tappedAt, now = new Date()) {
  if (!tappedAt) return now;
  const tapped = new Date(tappedAt);
  const age = now.getTime() - tapped.getTime();
  if (age < -TAP_SKEW_MS || age > TAP_TRUST_MS) throw unprocessable('TAPPED_AT_OUT_OF_RANGE');
  return age < 0 ? now : tapped;
}

/**
 * Saves a submission. A mentor's is accepted at once, because mentors are trusted
 * to have verified it; a participant's waits. The caller cannot choose which.
 */
export async function submit(user, enrollment, input, config, now) {
  const repeat = await earlier(user, enrollment, input.requestKey);
  if (repeat) return repeat;
  const today = todayIn(config.TIME_ZONE, now);
  await assertNotArchived(enrollment);
  const cycle = await assertOpen(enrollment, today);
  const { date, prayer, kind } = input;
  await assertStarted(input, config, lockTime(input.tappedAt, now));
  if (date < cycle.startDate || date > cycle.endDate || date > today) throw unprocessable('DATE_NOT_ALLOWED');
  if (date < enrollment.enrolledOn) throw unprocessable('BEFORE_ENROLLMENT'); // OQ-14
  const byMentor = user.role === 'MENTOR';
  return inTx(async (session) => {
    await claim(enrollment, session);
    const slot = { enrollmentId: enrollment._id, date, prayer };
    await assertSlotFree(slot, session);
    const [request] = await AttendanceRequest.create([{
      ...slot, kind,
      location: kind === 'ON_TIME' ? input.location : null,
      congregation: kind === 'ON_TIME' ? input.congregation : undefined,
      source: byMentor ? 'MENTOR' : 'PARTICIPANT',
      submittedBy: user._id, submittedOn: today, late: date < today,
      requestKey: input.requestKey, status: byMentor ? 'ACCEPTED' : 'PENDING',
    }], { session });
    if (byMentor) await saveRecord(request, user, session);
    await audit(user, byMentor ? 'ATTENDANCE_RECORDED' : 'ATTENDANCE_SUBMITTED', { targetId: request.id, cycleId: enrollment.cycleId }, session);
    return request;
  }).catch(sameKeyWon(user, enrollment, input.requestKey));
}

async function assertSlotFree(slot, session) {
  const taken = await PrayerRecord.exists({ ...slot, verification: 'VERIFIED' }).session(session)
    ?? await AttendanceRequest.exists({ ...slot, status: 'PENDING' }).session(session);
  if (taken) throw conflict('SLOT_TAKEN');
}

/** Creates the verified record. A voided one is reused, and its old values kept in history. */
async function saveRecord(request, verifier, session) {
  const slot = { enrollmentId: request.enrollmentId, date: request.date, prayer: request.prayer };
  const values = {
    kind: request.kind, location: request.location, congregation: request.congregation,
    verification: 'VERIFIED', source: request.source, submittedBy: request.submittedBy, verifiedBy: verifier._id,
    submittedOn: request.submittedOn, late: request.late, requestId: request._id,
  };
  const old = await PrayerRecord.findOne(slot).session(session);
  if (old?.verification === 'VERIFIED') throw conflict('SLOT_TAKEN');
  if (old) await PrayerRecord.updateOne({ _id: old._id }, { $set: values, $push: { history: snapshot(old) } }, { session });
  else await PrayerRecord.create([{ ...slot, ...values }], { session });
  if (request.kind === 'QAZA') {
    const key = { enrollmentId: slot.enrollmentId, originalDate: slot.date, prayer: slot.prayer };
    await QazaRecord.updateOne(key, { $set: { status: 'DUE' }, $unset: { completedOn: 1, submittedOn: 1, submittedBy: 1, verifiedBy: 1 } }, { session, upsert: true });
  }
}

const snapshot = ({ kind, location, congregation, verification, submittedBy, verifiedBy, requestId, updatedAt }) => ({
  kind, location, congregation, verification, submittedBy, verifiedBy, requestId, at: updatedAt,
});

/** The name of whoever reviewed something first, for the answer a second mentor gets. */
async function nameOf(userId) {
  const user = userId && await User.findById(userId).select('name').lean();
  return user?.name ?? null;
}

/** Any mentor may review, but only one review counts: a second one gets 409 with the first one's name. */
async function alreadyReviewed(requestId) {
  const done = await AttendanceRequest.findById(requestId).select('status reviewedBy').lean();
  return conflict('ALREADY_REVIEWED', { status: done?.status ?? null, by: await nameOf(done?.reviewedBy) });
}

/** Decides one waiting request inside the caller's transaction. Null when someone decided it first. */
async function decide(mentor, request, enrollment, { decision, reason, bulk = false }, session) {
  const decided = await AttendanceRequest.findOneAndUpdate(
    { _id: request._id, status: 'PENDING' },
    { status: decision, reviewedBy: mentor._id, reason }, { session, returnDocument: 'after' },
  );
  if (!decided) return null;
  if (decision === 'ACCEPTED') await saveRecord(decided, mentor, session);
  await audit(mentor, `ATTENDANCE_${decision}`, { targetId: String(request._id), cycleId: enrollment.cycleId, reason, ...(bulk && { details: { bulk } }) }, session);
  return decided;
}

/** A mentor decides on a participant's own submission. */
export async function review(mentor, requestId, decision, reason, config, now) {
  const decided = await inTx(async (session) => {
    const request = await AttendanceRequest.findById(requestId).session(session);
    const enrollment = request && await Enrollment.findById(request.enrollmentId).session(session);
    if (!enrollment) throw notFound();
    if (request.submittedBy.equals(mentor._id)) throw forbidden('OWN_SUBMISSION');
    await assertOpen(enrollment, todayIn(config.TIME_ZONE, now), session);
    await claim(enrollment, session);
    return decide(mentor, request, enrollment, { decision, reason }, session);
  });
  if (!decided) throw await alreadyReviewed(requestId);
  return decided;
}

/**
 * Accepts the chosen waiting requests of one participant's one day, in one transaction, each saved
 * and audited as a single acceptance would be. Ones someone else decided first are skipped and
 * reported with that person's name, so repeating the call changes nothing.
 */
export async function approveDay(mentor, enrollment, { date, requestIds }, config, now) {
  const ids = [...new Set(requestIds)];
  const requests = await AttendanceRequest.find({ _id: { $in: ids } }).lean();
  if (requests.length !== ids.length || requests.some((r) => !r.enrollmentId.equals(enrollment._id))) throw notFound();
  if (requests.some((r) => r.date !== date)) throw unprocessable('MIXED_DATES');
  if (requests.some((r) => r.submittedBy.equals(mentor._id))) throw forbidden('OWN_SUBMISSION');
  await assertOpen(enrollment, todayIn(config.TIME_ZONE, now));
  const approved = await inTx(async (session) => {
    await claim(enrollment, session);
    const done = [];
    for (const request of requests) {
      if (await decide(mentor, request, enrollment, { decision: 'ACCEPTED', bulk: true }, session)) done.push(String(request._id));
    }
    return done;
  });
  const left = requests.filter((r) => !approved.includes(String(r._id)));
  const skipped = await Promise.all(left.map(async (r) => ({ id: String(r._id), ...(await alreadyReviewed(r._id)).details })));
  return { approved, skipped };
}

export async function completeQaza(user, enrollment, qazaId, completedOn, config, now) {
  const today = todayIn(config.TIME_ZONE, now);
  await assertNotArchived(enrollment);
  await assertOpen(enrollment, today);
  const byMentor = user.role === 'MENTOR';
  return inTx(async (session) => {
    await claim(enrollment, session);
    const qaza = await QazaRecord.findOne({ _id: qazaId, enrollmentId: enrollment._id }).session(session);
    if (!qaza) throw notFound();
    if (completedOn < qaza.originalDate || completedOn > today) throw unprocessable('DATE_NOT_ALLOWED');
    const updated = await QazaRecord.findOneAndUpdate(
      { _id: qaza._id, status: 'DUE' },
      { status: byMentor ? 'COMPLETED' : 'COMPLETION_PENDING', completedOn, submittedOn: today, submittedBy: user._id, ...(byMentor && { verifiedBy: user._id }) },
      { session, returnDocument: 'after' },
    );
    if (!updated) throw conflict('QAZA_NOT_DUE');
    await audit(user, 'QAZA_COMPLETION_SUBMITTED', { targetId: qaza.id, cycleId: enrollment.cycleId }, session);
    return updated;
  });
}

/** A rejected completion goes back to DUE and keeps no reviewer, so only an acceptance can be named. */
async function qazaReviewed(qazaId) {
  const qaza = await QazaRecord.findById(qazaId).select('status verifiedBy').lean();
  return conflict('ALREADY_REVIEWED', { status: qaza?.status ?? null, by: qaza?.status === 'COMPLETED' ? await nameOf(qaza.verifiedBy) : null });
}

export async function reviewQaza(mentor, enrollment, qazaId, accepted, config, now) {
  await assertOpen(enrollment, todayIn(config.TIME_ZONE, now));
  return inTx(async (session) => {
    await claim(enrollment, session);
    const change = accepted ? { $set: { status: 'COMPLETED', verifiedBy: mentor._id } }
      : { $set: { status: 'DUE' }, $unset: { completedOn: 1, submittedOn: 1, submittedBy: 1 } };
    const qaza = await QazaRecord.findOneAndUpdate(
      { _id: qazaId, enrollmentId: enrollment._id, status: 'COMPLETION_PENDING', submittedBy: { $ne: mentor._id } },
      change, { session, returnDocument: 'after' },
    );
    if (!qaza) throw await qazaReviewed(qazaId);
    await audit(mentor, accepted ? 'QAZA_COMPLETION_ACCEPTED' : 'QAZA_COMPLETION_REJECTED', { targetId: qaza.id, cycleId: enrollment.cycleId }, session);
    return qaza;
  });
}

/** Voids a verified record, keeping its old values in history. An Admin's correction and a mentor's undo both go through here. */
async function voidRecord(record, session) {
  await PrayerRecord.updateOne({ _id: record._id }, { $set: { verification: 'VOIDED' }, $push: { history: snapshot(record) } }, { session });
  if (record.kind === 'QAZA') {
    await QazaRecord.updateOne({ enrollmentId: record.enrollmentId, originalDate: record.date, prayer: record.prayer }, { status: 'VOIDED' }, { session });
  }
}

/** An Admin correction. Ranks follow automatically; they cannot be set here or anywhere. */
export async function correct(admin, recordId, { action, location, congregation, reason }) {
  return inTx(async (session) => {
    const record = await PrayerRecord.findOne({ _id: recordId, verification: 'VERIFIED' }).session(session);
    if (!record) throw notFound();
    const enrollment = await Enrollment.findById(record.enrollmentId).session(session);
    await claim(enrollment, session);
    const cycle = await Cycle.findById(enrollment.cycleId).session(session);
    if (cycle.finalizedAt) throw unprocessable('CYCLE_FINALIZED');
    if (action === 'AMEND' && record.kind === 'QAZA') throw unprocessable('NOT_AMENDABLE');
    const $set = action === 'VOID' ? { verification: 'VOIDED' } : { location, congregation };
    if (action === 'VOID') await voidRecord(record, session);
    else await PrayerRecord.updateOne({ _id: record._id }, { $set, $push: { history: snapshot(record) } }, { session });
    const before = { location: record.location, congregation: record.congregation, verification: record.verification };
    await audit(admin, 'RECORD_CORRECTED', { targetId: record.id, cycleId: cycle._id, reason, details: { before, after: $set } }, session);
  });
}

/** A mentor may take back their own record this soon after making it. Later, only an Admin correction can. */
export const UNDO_WINDOW_MS = 2 * 60 * 1000;

/** Voids the record a mentor's own submission made, within the window. `requestId` is what the save answered with. */
export async function undo(mentor, requestId, now = new Date()) {
  return inTx(async (session) => {
    const request = await AttendanceRequest.findOne({ _id: requestId, source: 'MENTOR' }).session(session);
    if (!request) throw notFound();
    if (!request.submittedBy.equals(mentor._id)) throw forbidden('NOT_YOUR_RECORD');
    if (now.getTime() - request.createdAt.getTime() > UNDO_WINDOW_MS) throw unprocessable('UNDO_EXPIRED');
    const record = await PrayerRecord.findOne({ requestId: request._id, verification: 'VERIFIED' }).session(session);
    if (!record) throw notFound();
    const enrollment = await Enrollment.findById(record.enrollmentId).session(session);
    await claim(enrollment, session);
    const cycle = await Cycle.findById(enrollment.cycleId).session(session);
    if (cycle.finalizedAt) throw unprocessable('CYCLE_FINALIZED');
    await voidRecord(record, session);
    await audit(mentor, 'RECORD_UNDONE', { targetId: record.id, cycleId: cycle._id, details: { requestId: String(request._id) } }, session);
  });
}
