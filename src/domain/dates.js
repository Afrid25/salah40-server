import { CYCLE_DAYS } from './rules.js';

const DAY_MS = 86_400_000;
const toMs = (date) => Date.parse(`${date}T00:00:00Z`);

/** Campaign days are 'YYYY-MM-DD' text, so no time zone can shift them. */
export const addDays = (date, n) => new Date(toMs(date) + n * DAY_MS).toISOString().slice(0, 10);
export const diffDays = (from, to) => Math.round((toMs(to) - toMs(from)) / DAY_MS);
export const cycleEnd = (startDate) => addDays(startDate, CYCLE_DAYS - 1);

export function isDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = toMs(value);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

/** Today's date in the campaign time zone. */
export function todayIn(timeZone, now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

export function cycleState(cycle, today) {
  if (cycle.finalizedAt) return 'FINALIZED';
  if (today < cycle.startDate) return 'SCHEDULED';
  return today <= cycle.endDate ? 'ACTIVE' : 'ENDED';
}
