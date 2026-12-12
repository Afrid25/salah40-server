import { Cycle, Series } from '../models/index.js';
import { addDays, cycleEnd, cycleState, todayIn } from '../domain/dates.js';
import { currentRulesVersion } from '../domain/ranking.js';
import { conflict, unprocessable } from '../errors.js';
import { audit, inTx } from './audit.js';

const newCycle = (seriesId, number, startDate, awards = []) => ({
  seriesId, number, startDate, endDate: cycleEnd(startDate), awards,
});

export async function createSeries(actor, { name, startDate }, timeZone) {
  if (await Series.exists({})) throw conflict('SERIES_EXISTS'); // one recurring campaign for now
  return inTx(async (session) => {
    const [series] = await Series.create([{ name, timeZone }], { session });
    const [cycle] = await Cycle.create([newCycle(series._id, 1, startDate)], { session });
    await audit(actor, 'SERIES_CREATED', { targetId: series.id, cycleId: cycle._id }, session);
    return { series, cycle };
  });
}

const lastCycle = (seriesId) => Cycle.findOne({ seriesId }).sort({ number: -1 });

/** Starts each following cycle the day after the last one ends, unless paused. Safe to repeat. */
export async function rollCycles(now = new Date()) {
  for (const series of await Series.find({ pauseNext: false })) {
    const today = todayIn(series.timeZone, now);
    let last = await lastCycle(series._id);
    while (last && last.endDate < today) {
      const next = newCycle(series._id, last.number + 1, addDays(last.endDate, 1), last.awards);
      try {
        last = await Cycle.create(next);
        await audit(null, 'CYCLE_STARTED', { cycleId: last._id });
      } catch (error) {
        if (error.code !== 11000) throw error; // another process created it first
        last = await lastCycle(series._id);
      }
    }
  }
}

/**
 * The ranking rules a cycle is judged by: the version in force on the day it started, saved then
 * and never changed. A cycle that has not started yet would get today's version.
 */
export async function rulesVersionOf(cycle, today) {
  if (cycle.rulesVersion != null) return cycle.rulesVersion;
  if (cycleState(cycle, today) === 'SCHEDULED') return currentRulesVersion();
  // Only the first save counts, so two requests at once agree.
  await Cycle.updateOne({ _id: cycle._id, rulesVersion: null }, { rulesVersion: currentRulesVersion() });
  return (await Cycle.findById(cycle._id).select('rulesVersion').lean()).rulesVersion;
}

/** Saves the rules version of every cycle that has started without one. Safe to repeat. */
export async function fixStartedRules(today) {
  await Cycle.updateMany({ rulesVersion: null, startDate: { $lte: today } }, { rulesVersion: currentRulesVersion() });
}

/** Never touches an active cycle; only stops the next one from starting. */
export async function pauseNext(actor, series) {
  await Series.updateOne({ _id: series._id }, { pauseNext: true });
  await audit(actor, 'NEXT_CYCLE_PAUSED', { targetId: series.id });
}

export async function resume(actor, series, startDate, now) {
  const today = todayIn(series.timeZone, now);
  const last = await lastCycle(series._id);
  await inTx(async (session) => {
    await Series.updateOne({ _id: series._id }, { pauseNext: false }, { session });
    if (last.endDate < today) {
      if (!startDate || startDate < today) throw unprocessable('START_DATE_IN_PAST');
      await Cycle.create([newCycle(series._id, last.number + 1, startDate, last.awards)], { session });
    }
    await audit(actor, 'NEXT_CYCLE_RESUMED', { targetId: series.id }, session);
  });
}
