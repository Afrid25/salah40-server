import { PRAYERS } from './rules.js';

/**
 * Ranking rules, isolated here so the formula can change without touching
 * attendance or campaign code. Each cycle keeps the version in force when it started,
 * so a later change never reaches a running or finished cycle.
 */

/** Records must be verified, on time, in a mosque and in congregation. */
export const qualifies = (r) =>
  r.kind === 'ON_TIME' && r.verification === 'VERIFIED' && r.location === 'MOSQUE' && r.congregation === true;

/** Compared in this order, higher first. Nothing else may affect rank. */
export const RANKING_CRITERIA = Object.freeze([
  'onTimeMosqueCount', // always decides first, whatever the criteria below say
  'fiveMosqueDays',
  'fajrIshaMosqueCount',
]);

/**
 * Every version ever used. Add a new one with a higher number; never edit or remove an old one,
 * as cycles still refer to it. Version 2 was confirmed by the owner on 2026-12-11.
 */
export const RULE_SETS = new Map([
  [2, Object.freeze({ qualifies, criteria: RANKING_CRITERIA })],
]);

/** The newest version: what a cycle starting now is given. */
export const currentRulesVersion = () => Math.max(...RULE_SETS.keys());

function rulesFor(version) {
  const rules = RULE_SETS.get(version);
  if (!rules) throw new Error(`Unknown ranking rules version ${version}`);
  return rules;
}

export function rankingMetrics(records, version = currentRulesVersion()) {
  const { qualifies: counts } = rulesFor(version);
  // A set of date+prayer guarantees one prayer is never counted twice.
  const slots = new Set(records.filter(counts).map((r) => `${r.date}|${r.prayer}`));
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
export function denseRank(entries, version = currentRulesVersion()) {
  const { criteria } = rulesFor(version);
  const compare = (a, b) => {
    for (const key of criteria) if (a[key] !== b[key]) return b[key] - a[key];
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
