import { MILESTONE_DAYS, PRAYERS, QAZA_GRACE_DAYS } from './rules.js';
import { addDays } from './dates.js';

/** The last day on which a Qaza may be completed and still preserve its day. */
export const qazaDeadline = (originalDate) => addDays(originalDate, QAZA_GRACE_DAYS);

function qazaStatus(qaza, today) {
  const deadline = qazaDeadline(qaza.originalDate);
  if (qaza.status === 'COMPLETED') return qaza.completedOn <= deadline ? 'IN_TIME' : 'LAPSED';
  // Submitted in time but not yet verified: never broken automatically (OQ-35).
  if (qaza.status === 'COMPLETION_PENDING' && qaza.submittedOn <= deadline) return 'PENDING';
  return today > deadline ? 'LAPSED' : 'DUE';
}

/**
 * COMPLETE   five verified on-time mosque prayers: certain under every open question
 * PRESERVED  Qaza all completed in time: keeps the streak, adds nothing (OQ-16)
 * BROKEN     a Qaza was not completed by the end of the following day
 * AWAITING   undecided: unreported (OQ-03), home prayers (OQ-02), or pending
 */
export function dayStatus({ records, qazas, today }) {
  const states = qazas.map((q) => qazaStatus(q, today));
  if (states.includes('LAPSED')) return 'BROKEN';
  const onTime = records.filter((r) => r.kind === 'ON_TIME' && r.verification === 'VERIFIED');
  const covered = new Set([...onTime.map((r) => r.prayer), ...qazas.map((q) => q.prayer)]);
  if (covered.size < PRAYERS.length || states.some((s) => s !== 'IN_TIME')) return 'AWAITING';
  if (onTime.some((r) => r.location === 'HOME')) return 'AWAITING';
  return qazas.length > 0 ? 'PRESERVED' : 'COMPLETE';
}

/** One entry per day from `from` to the earlier of `to` and yesterday. Today is unfinished. */
export function evaluateDays({ from, to, today, records, qazas }) {
  const group = (list, key) => Map.groupBy(list, (item) => item[key]);
  const recordsByDay = group(records, 'date');
  const qazasByDay = group(qazas, 'originalDate');
  const days = [];
  for (let date = from; date <= to && date < today; date = addDays(date, 1)) {
    const status = dayStatus({
      records: recordsByDay.get(date) ?? [], qazas: qazasByDay.get(date) ?? [], today,
    });
    days.push({ date, status });
  }
  return days;
}

export function streakOf(days) {
  let count = 0;
  let awaiting = 0;
  for (const { status } of days) {
    if (status === 'BROKEN') { count = 0; awaiting = 0; }
    else if (status === 'COMPLETE') count += 1;
    else if (status === 'AWAITING') awaiting += 1;
  }
  return { days: count, awaitingDays: awaiting, provisional: awaiting > 0 };
}

/**
 * Finds runs of seven consecutive COMPLETE days. Deliberately does not use the
 * streak number, which steps over unverified days. `used` holds dates already in
 * a saved milestone, so late verification can never award a day twice.
 */
export function newMilestones(days, used = new Set()) {
  const found = [];
  let window = [];
  let run = 0;
  for (const { date, status } of days) {
    if (status !== 'COMPLETE') { window = []; run = 0; continue; }
    run += 1;
    window = used.has(date) ? [] : [...window, date];
    if (window.length === MILESTONE_DAYS) {
      found.push({ firstDate: window[0], lastDate: date, runLength: Math.floor(run / MILESTONE_DAYS) * MILESTONE_DAYS });
      window = [];
    }
  }
  return found;
}
