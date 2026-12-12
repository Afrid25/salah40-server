import { AttendanceRequest, Cycle, Enrollment, QazaRecord, RankingSnapshot, Review } from '../models/index.js';
import { cycleState, todayIn } from '../domain/dates.js';
import { qazaDeadline } from '../domain/streak.js';
import { conflict, unprocessable } from '../errors.js';
import { audit, inTx } from './audit.js';
import { rankCycle } from './progress.js';
import { rulesVersionOf } from './cycles.js';

const DUPLICATE_KEY = 11000;

/** Whether anything in the cycle still waits for a person. */
export async function itemsPending(cycle, session = null) {
  const enrollmentId = { $in: await Enrollment.distinct('_id', { cycleId: cycle._id }).session(session) };
  const requests = await AttendanceRequest.countDocuments({ enrollmentId, status: 'PENDING' }).session(session);
  const qaza = await QazaRecord.countDocuments({ enrollmentId, status: 'COMPLETION_PENDING' }).session(session);
  const reviews = await Review.countDocuments({ cycleId: cycle._id, status: 'OPEN' }).session(session);
  return requests + qaza + reviews > 0;
}

/** `admin` is null when it happens by itself. */
export async function finalize(admin, cycle, config, now) {
  const today = todayIn(config.TIME_ZONE, now);
  const state = cycleState(cycle, today);
  if (state === 'FINALIZED') throw conflict('ALREADY_FINALIZED');
  // The last day's Qaza may still be completed on the day after it.
  if (state !== 'ENDED' || today <= qazaDeadline(cycle.endDate)) throw unprocessable('CYCLE_NOT_ENDED');
  await inTx(async (session) => {
    const locked = await Cycle.updateOne({ _id: cycle._id, finalizedAt: null }, { finalizedAt: new Date() }, { session });
    if (locked.modifiedCount !== 1) throw conflict('ALREADY_FINALIZED');
    // Closing every enrollment conflicts with any attendance write still in progress.
    await Enrollment.updateMany({ cycleId: cycle._id }, { closedAt: new Date() }, { session });
    if (await itemsPending(cycle, session)) throw conflict('ITEMS_PENDING');
    await audit(admin, 'CYCLE_FINALIZED', { cycleId: cycle._id }, session);
  });
  return ensureSnapshot(cycle);
}

/** After locking, nothing can change, so this is safe to run again if it was interrupted. */
export async function ensureSnapshot(cycle) {
  // An ended cycle has always started, so its end date is a safe 'today'.
  const rulesVersion = await rulesVersionOf(cycle, cycle.endDate);
  const entries = await rankCycle(cycle._id, rulesVersion);
  await RankingSnapshot.updateOne({ cycleId: cycle._id }, { $setOnInsert: { rulesVersion, entries } }, { upsert: true }).catch((error) => {
    if (error.code !== DUPLICATE_KEY) throw error; // someone else saved the same one first
  });
  return RankingSnapshot.findOne({ cycleId: cycle._id }).lean();
}

/** Adds the award for each rank. Equal ranks always get the same one. */
export function withAwards(entries, awards) {
  const byRank = new Map(awards.map((a) => [a.rank, a.title]));
  return entries.map((e) => ({ ...e, award: e.onTimeMosqueCount > 0 ? byRank.get(e.rank) ?? null : null }));
}

// A leading = + - @ would run as a formula in a spreadsheet.
const cell = (value) => {
  const text = String(value ?? '');
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
};

/** For giving out awards: the Admin only. */
export function privateCsv(entries) {
  const header = ['Rank', 'Code', 'Name', 'On-time mosque prayers', 'Five-prayer mosque days', 'Fajr + Isha', 'Award'];
  return toCsv(header, entries.map((e) => [e.rank, e.code, e.displayName, e.onTimeMosqueCount, e.fiveMosqueDays, e.fajrIshaMosqueCount, e.award]));
}

/** Holds no real names, login codes or attendance. */
export const shareableCsv = (entries) => toCsv(['Rank', 'Participant', 'Award'], entries.map((e) => [e.rank, e.label, e.award]));

function toCsv(header, rows) {
  return `﻿${[header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`; // BOM so Excel reads Bangla
}
