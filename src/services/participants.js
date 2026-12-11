import { ConsentRecord, Cycle, Enrollment, OneTimeCode, Participant, Session, User } from '../models/index.js';
import { accountTypeFor } from '../domain/rules.js';
import { cycleState, todayIn } from '../domain/dates.js';
import { conflict, notFound, unprocessable } from '../errors.js';
import { readableCode } from '../crypto.js';
import { audit, inTx } from './audit.js';
import { mayUse } from './auth.js';

async function openCycle(cycleId, today) {
  const cycle = await Cycle.findById(cycleId);
  if (!cycle) throw notFound();
  if (!['SCHEDULED', 'ACTIVE'].includes(cycleState(cycle, today))) throw unprocessable('CYCLE_CLOSED');
  return cycle;
}

async function activeMentor(mentorId) {
  const mentor = await User.findOne({ _id: mentorId, role: 'MENTOR' });
  if (!mentor || !await mayUse(mentor)) throw unprocessable('MENTOR_NOT_ACTIVE');
  return mentor;
}

function assertEligible(birthDate, cycle) {
  if (accountTypeFor(birthDate, cycle.startDate) !== 'CAMPAIGN') throw unprocessable('NOT_ELIGIBLE');
}

const enrollmentFor = (participant, cycle, mentorId, today) => ({
  participantId: participant._id, cycleId: cycle._id, mentorId, enrolledOn: today < cycle.startDate ? cycle.startDate : today,
});

export async function createParticipant(actor, input, config, now) {
  // Real children must not be registered before consent rules are approved (OQ-07).
  if (!config.MINOR_REGISTRATION_ENABLED) throw unprocessable('MINOR_REGISTRATION_DISABLED');
  const today = todayIn(config.TIME_ZONE, now);
  const cycle = await openCycle(input.cycleId, today);
  assertEligible(input.birthDate, cycle);
  const mentorId = actor.role === 'MENTOR' ? actor._id : (await activeMentor(input.mentorId))._id;
  const displayName = input.displayName.normalize('NFC').trim();
  const duplicate = await Participant.exists({ displayName, birthDate: input.birthDate });
  if (duplicate && actor.role === 'ADMIN' && !input.confirmNotDuplicate) throw conflict('POSSIBLE_DUPLICATE');
  return inTx(async (session) => {
    const [participant] = await Participant.create([{ code: `S40-${readableCode(6)}`, publicCode: `P-${readableCode(5)}`, displayName, birthDate: input.birthDate, createdBy: actor._id }], { session });
    const [enrollment] = await Enrollment.create([enrollmentFor(participant, cycle, mentorId, today)], { session });
    await audit(actor, 'PARTICIPANT_CREATED', { targetId: participant.id, cycleId: cycle._id }, session);
    // A mentor is not told, as that would reveal who else is registered.
    if (duplicate) await audit(actor, 'POSSIBLE_DUPLICATE', { targetId: participant.id }, session);
    return { participant, enrollment };
  });
}

export async function enrollExisting(actor, { participantId, cycleId, mentorId }, config, now) {
  const today = todayIn(config.TIME_ZONE, now);
  const cycle = await openCycle(cycleId, today);
  const participant = await Participant.findOne({ _id: participantId, archivedAt: null });
  if (!participant) throw notFound();
  assertEligible(participant.birthDate, cycle);
  if (participant.consentStatus !== 'GRANTED') throw unprocessable('CONSENT_REQUIRED');
  await activeMentor(mentorId);
  return inTx(async (session) => {
    const [enrollment] = await Enrollment.create([enrollmentFor(participant, cycle, mentorId, today)], { session });
    await audit(actor, 'PARTICIPANT_ENROLLED', { targetId: participant.id, cycleId }, session);
    return enrollment;
  });
}

/** Records consent the Admin has checked, or its withdrawal. Withdrawal takes effect at once; nothing is erased. */
export async function recordConsent(admin, participantId, input, config, now) {
  const granted = input.status === 'GRANTED';
  if (granted && input.consentDate > todayIn(config.TIME_ZONE, now)) throw unprocessable('DATE_NOT_ALLOWED');
  if (!await Participant.exists({ _id: participantId })) throw notFound();
  await inTx(async (session) => {
    const participant = await Participant.findOneAndUpdate(
      { _id: participantId, consentStatus: granted ? { $ne: 'GRANTED' } : 'GRANTED', ...(granted && { archivedAt: null }) },
      { $set: { consentStatus: input.status }, ...(!granted && { $unset: { publicName: 1 } }) }, { session },
    );
    if (!participant) throw conflict('CONSENT_UNCHANGED');
    const { status, method, consentDate, reason } = input;
    await ConsentRecord.create([{ participantId, status, method, consentDate, reason, recordedBy: admin._id }], { session });
    if (participant.userId) await User.updateOne({ _id: participant.userId }, { status: granted ? 'ACTIVE' : 'SUSPENDED' }, { session });
    if (!granted) {
      await OneTimeCode.deleteMany({ participantId: participant._id }, { session });
      if (participant.userId) await Session.deleteMany({ userId: participant.userId }, { session });
      // Conflicts with any attendance being saved right now, so none slips in after withdrawal.
      await Enrollment.updateMany({ participantId: participant._id }, { $inc: { writes: 1 } }, { session });
    }
    await audit(admin, `CONSENT_${status}`, { targetId: participant.id, reason }, session);
  });
}

/** The nickname other participants may see. Without one they see only a neutral code. */
export async function setPublicName(admin, participantId, publicName) {
  const name = publicName?.normalize('NFC') ?? null;
  const participant = await Participant.findOne({ _id: participantId, archivedAt: null });
  if (!participant) throw notFound();
  if (name && participant.consentStatus !== 'GRANTED') throw unprocessable('CONSENT_REQUIRED');
  if (name && name.toLowerCase() === participant.displayName.toLowerCase()) throw unprocessable('PUBLIC_NAME_IS_REAL_NAME');
  await inTx(async (session) => {
    const saved = await Participant.updateOne(
      { _id: participantId, archivedAt: null, ...(name && { consentStatus: 'GRANTED' }) },
      name ? { publicName: name } : { $unset: { publicName: 1 } }, { session },
    );
    if (saved.matchedCount !== 1) throw unprocessable('CONSENT_REQUIRED');
    await audit(admin, name ? 'PUBLIC_NAME_SET' : 'PUBLIC_NAME_CLEARED', { targetId: String(participantId) }, session);
  });
}

/** Corrects a name. The birth date decides eligibility, so it cannot be edited here. */
export async function rename(actor, enrollment, displayName) {
  const name = displayName.normalize('NFC');
  await inTx(async (session) => {
    const participant = await Participant.findOneAndUpdate({ _id: enrollment.participantId, archivedAt: null }, { displayName: name }, { session });
    if (!participant) throw notFound();
    if (participant.userId) await User.updateOne({ _id: participant.userId }, { name }, { session });
    await audit(actor, 'PARTICIPANT_RENAMED', { targetId: participant.id }, session);
  });
}

export async function reassign(actor, enrollment, mentorId) {
  await activeMentor(mentorId);
  await inTx(async (session) => {
    await Enrollment.updateOne({ _id: enrollment._id }, { mentorId }, { session });
    await audit(actor, 'MENTOR_REASSIGNED', { targetId: enrollment.id, cycleId: enrollment.cycleId, details: { from: String(enrollment.mentorId), to: String(mentorId) } }, session);
  });
}

/** The enrollment, if this person may see it. Anything else looks like it does not exist. */
export async function enrollmentInScope(user, enrollmentId) {
  const enrollment = await Enrollment.findById(enrollmentId);
  if (!enrollment) throw notFound();
  const allowed = user.role === 'ADMIN'
    || (user.role === 'MENTOR' && enrollment.mentorId.equals(user._id))
    || (user.role === 'PARTICIPANT' && enrollment.participantId.equals(user.participantId));
  if (!allowed) throw notFound();
  return enrollment;
}
