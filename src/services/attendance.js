import { AttendanceRequest, Cycle, Enrollment, Participant, PrayerRecord, QazaRecord } from '../models/index.js';
import { cycleState, todayIn } from '../domain/dates.js';
import { conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { audit, inTx } from './audit.js';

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

/** No child takes part without consent. Call after claim(), in the same transaction. */
async function assertConsent(enrollment, session) {
  const { consentStatus } = await Participant.findById(enrollment.participantId).session(session);
  if (consentStatus !== 'GRANTED') throw unprocessable('CONSENT_REQUIRED');
}

async function assertNotArchived(enrollment) {
  if (!await Participant.exists({ _id: enrollment.participantId, archivedAt: null })) throw notFound();
}

/**
 * Saves a submission. A mentor's is accepted at once, because mentors are trusted
 * to have verified it; a participant's waits. The caller cannot choose which.
 */
export async function submit(user, enrollment, input, config, now) {
  const repeat = await AttendanceRequest.findOne({ submittedBy: user._id, requestKey: input.requestKey });
  if (repeat) {
    if (!repeat.enrollmentId.equals(enrollment._id)) throw conflict('REQUEST_KEY_REUSED');
    return repeat;
  }
  const today = todayIn(config.TIME_ZONE, now);
  await assertNotArchived(enrollment);
  const cycle = await assertOpen(enrollment, today);
  const { date, prayer, kind } = input;
  if (date < cycle.startDate || date > cycle.endDate || date > today) throw unprocessable('DATE_NOT_ALLOWED');
  if (date < enrollment.enrolledOn) throw unprocessable('BEFORE_ENROLLMENT'); // OQ-14
  const byMentor = user.role === 'MENTOR';
  return inTx(async (session) => {
    await claim(enrollment, session);
    await assertConsent(enrollment, session);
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
  });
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

/** A mentor decides on a participant's own submission. */
export async function review(mentor, requestId, decision, reason, config, now) {
  return inTx(async (session) => {
    const request = await AttendanceRequest.findById(requestId).session(session);
    const enrollment = request && await Enrollment.findById(request.enrollmentId).session(session);
    if (!enrollment?.mentorId.equals(mentor._id)) throw notFound();
    if (request.submittedBy.equals(mentor._id)) throw forbidden('OWN_SUBMISSION');
    await assertOpen(enrollment, todayIn(config.TIME_ZONE, now), session);
    await claim(enrollment, session);
    if (decision === 'ACCEPTED') await assertConsent(enrollment, session); // rejecting is always possible
    const decided = await AttendanceRequest.findOneAndUpdate(
      { _id: request._id, status: 'PENDING' },
      { status: decision, reviewedBy: mentor._id, reason }, { session, returnDocument: 'after' },
    );
    if (!decided) throw conflict('ALREADY_REVIEWED');
    if (decision === 'ACCEPTED') await saveRecord(decided, mentor, session);
    await audit(mentor, `ATTENDANCE_${decision}`, { targetId: request.id, cycleId: enrollment.cycleId, reason }, session);
    return decided;
  });
}

export async function completeQaza(user, enrollment, qazaId, completedOn, config, now) {
  const today = todayIn(config.TIME_ZONE, now);
  await assertNotArchived(enrollment);
  await assertOpen(enrollment, today);
  const byMentor = user.role === 'MENTOR';
  return inTx(async (session) => {
    await claim(enrollment, session);
    await assertConsent(enrollment, session);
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

export async function reviewQaza(mentor, enrollment, qazaId, accepted, config, now) {
  await assertOpen(enrollment, todayIn(config.TIME_ZONE, now));
  return inTx(async (session) => {
    await claim(enrollment, session);
    if (accepted) await assertConsent(enrollment, session);
    const change = accepted ? { $set: { status: 'COMPLETED', verifiedBy: mentor._id } }
      : { $set: { status: 'DUE' }, $unset: { completedOn: 1, submittedOn: 1, submittedBy: 1 } };
    const qaza = await QazaRecord.findOneAndUpdate(
      { _id: qazaId, enrollmentId: enrollment._id, status: 'COMPLETION_PENDING', submittedBy: { $ne: mentor._id } },
      change, { session, returnDocument: 'after' },
    );
    if (!qaza) throw conflict('ALREADY_REVIEWED');
    await audit(mentor, accepted ? 'QAZA_COMPLETION_ACCEPTED' : 'QAZA_COMPLETION_REJECTED', { targetId: qaza.id, cycleId: enrollment.cycleId }, session);
    return qaza;
  });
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
    await PrayerRecord.updateOne({ _id: record._id }, { $set, $push: { history: snapshot(record) } }, { session });
    if (action === 'VOID' && record.kind === 'QAZA') {
      await QazaRecord.updateOne({ enrollmentId: record.enrollmentId, originalDate: record.date, prayer: record.prayer }, { status: 'VOIDED' }, { session });
    }
    const before = { location: record.location, congregation: record.congregation, verification: record.verification };
    await audit(admin, 'RECORD_CORRECTED', { targetId: record.id, cycleId: cycle._id, reason, details: { before, after: $set } }, session);
  });
}
