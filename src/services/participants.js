import { Cycle, Enrollment, Participant, User } from '../models/index.js';
import { accountTypeFor } from '../domain/rules.js';
import { cycleState, todayIn } from '../domain/dates.js';
import { conflict, notFound, unprocessable } from '../errors.js';
import { readableCode } from '../crypto.js';
import { audit, inTx } from './audit.js';
import { mayUse } from './access.js';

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
  // A switch the owner may turn off to stop new registrations.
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
  await activeMentor(mentorId);
  return inTx(async (session) => {
    const [enrollment] = await Enrollment.create([enrollmentFor(participant, cycle, mentorId, today)], { session });
    await audit(actor, 'PARTICIPANT_ENROLLED', { targetId: participant.id, cycleId }, session);
    return enrollment;
  });
}

/** The nickname other participants may see. Without one they see only a neutral code. */
export async function setPublicName(admin, participantId, publicName) {
  const name = publicName?.normalize('NFC') ?? null;
  const participant = await Participant.findOne({ _id: participantId, archivedAt: null });
  if (!participant) throw notFound();
  if (name && name.toLowerCase() === participant.displayName.toLowerCase()) throw unprocessable('PUBLIC_NAME_IS_REAL_NAME');
  await inTx(async (session) => {
    const saved = await Participant.updateOne(
      { _id: participantId, archivedAt: null },
      name ? { publicName: name } : { $unset: { publicName: 1 } }, { session },
    );
    if (saved.matchedCount !== 1) throw notFound(); // archived meanwhile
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

/**
 * The enrollment, if this person may see it. Anything else looks like it does not exist.
 * Owner decision (2026-12-12): the campaign runs at one mosque, so every active, authorized mentor
 * serves every child, as with a class register. Only active mentors get this far: the session check
 * runs mayUse on every request. The enrollment's mentorId only says who added the child.
 */
export async function enrollmentInScope(user, enrollmentId) {
  const enrollment = await Enrollment.findById(enrollmentId);
  if (!enrollment) throw notFound();
  const allowed = user.role === 'ADMIN' || user.role === 'MENTOR'
    || (user.role === 'PARTICIPANT' && enrollment.participantId.equals(user.participantId));
  if (!allowed) throw notFound();
  return enrollment;
}
