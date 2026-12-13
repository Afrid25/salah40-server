/** Confirmed business constants. See salah40-client/docs/BUSINESS-RULES.md. */
export const PRAYERS = Object.freeze(['FAJR', 'DHUHR', 'ASR', 'MAGHRIB', 'ISHA']);
export const LOCATIONS = Object.freeze(['MOSQUE', 'HOME']);
export const CYCLE_DAYS = 40;
export const MILESTONE_DAYS = 7;

/** Confirmed rule: Qaza may be completed up to the end of the following day. Not configurable. */
export const QAZA_GRACE_DAYS = 1;

/** Deprecated (BR-62): how consent was recorded before it stopped being required. Kept to read old ConsentRecords. */
export const CONSENT_METHODS = Object.freeze(['PAPER_FORM']);
/** Deprecated (BR-62): a mentor's tick when creating a child's login, in old ConsentRecords. */
export const MENTOR_CONSENT = 'MENTOR_CONFIRMED';

/** Children have no email. This one only fills the field, and no mail server can ever own it. */
export const CHILD_EMAIL_DOMAIN = '@child.salah40.invalid';

/** Age policy lives here alone, so the owner can change it without restructuring. */
export const AGE_POLICY = Object.freeze([
  { min: 7, max: 15, accountType: 'CAMPAIGN' },
  { min: 16, max: 17, accountType: 'PERSONAL' }, // temporary product decision
  { min: 18, max: Infinity, accountType: 'PERSONAL' },
]);

export function ageOn(birthDate, onDate) {
  const [by, bm, bd] = birthDate.split('-').map(Number);
  const [y, m, d] = onDate.split('-').map(Number);
  const hadBirthday = m > bm || (m === bm && d >= bd);
  return y - by - (hadBirthday ? 0 : 1);
}

/** 'CAMPAIGN', 'PERSONAL', or null when no account is allowed. */
export function accountTypeFor(birthDate, onDate) {
  const age = ageOn(birthDate, onDate);
  return AGE_POLICY.find((p) => age >= p.min && age <= p.max)?.accountType ?? null;
}
