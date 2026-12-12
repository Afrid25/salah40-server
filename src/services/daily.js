import { Cycle } from '../models/index.js';
import { addDays, todayIn } from '../domain/dates.js';
import { fixStartedRules, rollCycles } from './cycles.js';
import { finalize, itemsPending } from './results.js';

/** Someone else finished it first, or something still waits for a person. */
const EXPECTED = new Set(['ALREADY_FINALIZED', 'ITEMS_PENDING']);

/** Finalizes each cycle whose last Qaza deadline has passed (from day 42), once nothing waits for a person. */
async function finalizeEnded(config, now) {
  const yesterday = addDays(todayIn(config.TIME_ZONE, now), -1);
  for (const cycle of await Cycle.find({ finalizedAt: null, endDate: { $lt: yesterday } })) {
    if (await itemsPending(cycle)) continue;
    await finalize(null, cycle, config, now).catch((error) => { if (!EXPECTED.has(error.code)) throw error; });
  }
}

/**
 * Everything that happens because time passed. There is no timer: it runs when someone opens the app
 * and once a day from a cron job. Safe to repeat, and to run twice at once. Qaza deadlines need nothing
 * here, as they are worked out from the dates whenever a day is read.
 */
export async function catchUp(config, now = new Date()) {
  await rollCycles(now);
  await fixStartedRules(todayIn(config.TIME_ZONE, now));
  await finalizeEnded(config, now);
}

/** For requests: whoever asked still gets an answer if this fails, and the next request tries again. */
export const tryCatchUp = (config) => catchUp(config).catch((error) => {
  console.error(JSON.stringify({ level: 'error', event: 'catch-up', name: error.name, code: error.code }));
});
