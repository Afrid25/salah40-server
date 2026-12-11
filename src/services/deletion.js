import { DeletionRequest, Enrollment, OneTimeCode, Participant, PrayerRecord, Session, User } from '../models/index.js';
import { conflict, notFound, unprocessable } from '../errors.js';
import { audit, inTx } from './audit.js';

const EXPIRES_MS = 10 * 60_000;

export async function preview(admin, participantId) {
  const target = await Participant.findOne({ _id: participantId, archivedAt: null });
  if (!target) throw notFound();
  const request = await DeletionRequest.create({
    adminId: admin._id, targetType: 'PARTICIPANT', targetId: target._id, targetVersion: target.updatedAt, expiresAt: new Date(Date.now() + EXPIRES_MS),
  });
  await audit(admin, 'DELETION_OPENED', { targetId: target.id });
  const enrollmentIds = await Enrollment.distinct('_id', { participantId: target._id });
  return {
    id: request.id, name: target.displayName, code: target.code, reversible: true,
    enrollments: enrollmentIds.length, records: await PrayerRecord.countDocuments({ enrollmentId: { $in: enrollmentIds } }),
  };
}

async function advance(admin, id, from, to, session = null) {
  const request = await DeletionRequest.findOneAndUpdate(
    { _id: id, adminId: admin._id, state: from, expiresAt: { $gt: new Date() } }, { state: to }, { session, returnDocument: 'after' },
  );
  if (!request) throw conflict('DELETION_NOT_READY');
  return request;
}

/** Confirmation 1. */
export async function acknowledge(admin, id) {
  const request = await advance(admin, id, 'PREVIEWED', 'ACKNOWLEDGED');
  await audit(admin, 'DELETION_ACKNOWLEDGED', { targetId: String(request.targetId) });
}

/** Confirmation 2. Archives: hides the profile and blocks login, but keeps every record. */
export async function execute(admin, id, { phrase, reason }) {
  try {
    if (phrase !== 'DELETE') throw unprocessable('WRONG_PHRASE');
    await inTx(async (session) => {
      const request = await advance(admin, id, 'ACKNOWLEDGED', 'EXECUTED', session);
      const participant = await Participant.findOneAndUpdate(
        { _id: request.targetId, updatedAt: request.targetVersion, archivedAt: null }, { archivedAt: new Date() }, { session },
      );
      if (!participant) throw conflict('CHANGED_SINCE_PREVIEW');
      await OneTimeCode.deleteMany({ participantId: participant._id }, { session });
      if (participant.userId) {
        await User.updateOne({ _id: participant.userId }, { status: 'SUSPENDED' }, { session });
        await Session.deleteMany({ userId: participant.userId }, { session });
      }
      await audit(admin, 'DELETION_EXECUTED', { targetId: participant.id, reason }, session);
    });
  } catch (error) {
    await audit(admin, 'DELETION_EXECUTED', { outcome: 'REFUSED', targetId: id, details: { code: error.code } });
    throw error;
  }
}

export async function restore(admin, participantId, reason) {
  await inTx(async (session) => {
    const participant = await Participant.findOneAndUpdate({ _id: participantId, archivedAt: { $ne: null } }, { $unset: { archivedAt: 1 } }, { session });
    if (!participant) throw notFound();
    const mayLogIn = participant.userId && participant.consentStatus === 'GRANTED';
    if (mayLogIn) await User.updateOne({ _id: participant.userId }, { status: 'ACTIVE' }, { session });
    await audit(admin, 'PARTICIPANT_RESTORED', { targetId: participant.id, reason }, session);
  });
}
