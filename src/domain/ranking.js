import { PRAYERS } from './rules.js';

/**
 * Ranking rules, isolated here so the formula can change without touching
 * attendance or campaign code. Version 2, confirmed by the owner on 2026-12-11.
 */
export const RANKING_RULES_VERSION = 2;

/** Compared in this order, higher first. Nothing else may affect rank. */
export const RANKING_CRITERIA = Object.freeze([
  'onTimeMosqueCount', // always decides first, whatever the criteria below say
  'fiveMosqueDays',
  'fajrIshaMosqueCount',
]);

/** Records must be verified, on time, in a mosque and in congregation. */
export const qualifies = (r) =>
  r.kind === 'ON_TIME' && r.verification === 'VERIFIED' && r.location === 'MOSQUE' && r.congregation === true;

export function rankingMetrics(records) {
  // A set of date+prayer guarantees one prayer is never counted twice.
  const slots = new Set(records.filter(qualifies).map((r) => `${r.date}|${r.prayer}`));
  const byDay = new Map();
  let fajrIsha = 0;
  for (const slot of slots) {
    const [date, prayer] = slot.split('|');
    byDay.set(date, (byDay.get(date) ?? 0) + 1);
    if (prayer === 'FAJR' || prayer === 'ISHA') fajrIsha += 1;
  }
  return {
    onTimeMosqueCount: slots.size,
    fiveMosqueDays: [...byDay.values()].filter((n) => n === PRAYERS.length).length,
    fajrIshaMosqueCount: fajrIsha,
  };
}

/** Dense ranking: 1, 1, 1, 2, 3. Equal metrics always share a rank. */
export function denseRank(entries) {
  const compare = (a, b) => {
    for (const key of RANKING_CRITERIA) if (a[key] !== b[key]) return b[key] - a[key];
    return 0;
  };
  let rank = 0;
  return entries.toSorted(compare).map((entry, i, sorted) => {
    if (i === 0 || compare(sorted[i - 1], entry) !== 0) rank += 1;
    return { ...entry, rank };
  });
}

/** Verified on-time prayers; a prayer is in exactly one place. */
export function prayerCounts(records) {
  const valid = records.filter((r) => r.kind === 'ON_TIME' && r.verification === 'VERIFIED');
  const mosque = valid.filter((r) => r.location === 'MOSQUE').length;
  return { mosque, home: valid.length - mosque, total: valid.length };
}
