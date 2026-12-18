import { z } from 'zod';
import { isDate } from '../domain/dates.js';
import { FUNDS, MAX_AMOUNT, MAX_DESCRIPTION, MAX_DONOR, MAX_NOTE, NOTICE_BODY_MAX, NOTICE_TITLE_MAX } from '../domain/funds.js';
import { LOCATIONS, PRAYERS } from '../domain/rules.js';
import { REPORT_DESCRIPTION_MAX, REPORT_MAX_ROWS, REPORT_MIN_ROWS, REPORT_NAME_MAX, REPORT_STATUSES } from '../domain/weeklyReports.js';
import { MAX_PASSWORD, MIN_PASSWORD, USERNAME } from '../services/childLogins.js';

const id = z.string().regex(/^[0-9a-f]{24}$/i);
const date = z.string().refine(isDate);
const name = z.string().trim().min(1).max(100);
const reason = z.string().trim().min(3).max(500);
const password = z.string().min(MIN_PASSWORD).max(MAX_PASSWORD);
const prayer = z.enum(PRAYERS);
/** When the mentor tapped, from a phone that was offline. The server decides how far to believe it. */
const tappedAt = z.iso.datetime().optional();
const placed = { location: z.enum(LOCATIONS), congregation: z.boolean() };

/** Congregation means mosque congregation, so it is refused for home prayers. */
const noHomeCongregation = (schema, exempt = () => false) =>
  schema.refine((v) => exempt(v) || v.location === 'MOSQUE' || !v.congregation, { path: ['congregation'] });

const notice = {
  title: z.string().trim().min(1).max(NOTICE_TITLE_MAX),
  body: z.string().trim().min(1).max(NOTICE_BODY_MAX),
  expiresOn: date.nullable(),
  isPinned: z.boolean(),
};

const fundAmount = z.number().int().min(1).max(MAX_AMOUNT);
const reportRow = z.strictObject({ name: z.string().trim().min(1).max(REPORT_NAME_MAX), description: z.string().trim().max(REPORT_DESCRIPTION_MAX).default('') });

export const schemas = {
  weeklyReport: z.strictObject({
    startDate: date, endDate: date, items: z.array(reportRow).min(REPORT_MIN_ROWS).max(REPORT_MAX_ROWS), status: z.enum(REPORT_STATUSES).default('draft'),
  }).refine((v) => v.startDate <= v.endDate, { path: ['endDate'], message: 'before start' }),
  // Money in names the giver and is either cash (an amount) or an item (no amount, so the description says what). A day may be unknown.
  fundEntry: z.discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('IN'), fund: z.enum(FUNDS), donorName: z.string().trim().min(1).max(MAX_DONOR), isAnonymous: z.boolean().default(false),
      amount: fundAmount.optional(), note: z.string().trim().max(MAX_DESCRIPTION).default(''), date: date.nullable().default(null),
    }).refine((v) => v.amount !== undefined || v.note !== '', { path: ['note'], message: 'an item needs a description' }),
    z.strictObject({
      type: z.literal('OUT'), fund: z.enum(FUNDS), amount: fundAmount, date, note: z.string().trim().min(1).max(MAX_NOTE),
    }),
  ]),
  fundReversal: z.strictObject({ reason: z.string().trim().min(1).max(MAX_NOTE) }),
  notice: z.strictObject({ ...notice, expiresOn: notice.expiresOn.default(null), isPinned: notice.isPinned.default(false) }),
  noticeChange: z.strictObject(notice).partial().refine((v) => Object.keys(v).length > 0),
  prayerLocation: z.strictObject({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }),
  publicName: z.strictObject({ publicName: z.string().trim().min(1).max(30).nullable() }),
  childLogin: z.strictObject({ username: z.string().trim().toLowerCase().regex(USERNAME), password }),
  childPassword: z.strictObject({ password }),
  changePassword: z.strictObject({ currentPassword: z.string().min(1).max(MAX_PASSWORD), newPassword: password }),
  rename: z.strictObject({ displayName: name }),
  language: z.strictObject({ language: z.enum(['bn', 'en']) }),
  mentor: z.strictObject({ email: z.email().max(200), name, password: password.optional() }),
  mentorPassword: z.strictObject({ password }),
  suspend: z.strictObject({ suspended: z.boolean() }),
  revoke: z.strictObject({ reason }),
  series: z.strictObject({ name, startDate: date }),
  resume: z.strictObject({ startDate: date.optional() }),
  awards: z.strictObject({
    awards: z.array(z.strictObject({ rank: z.int().min(1).max(100), title: name })).max(100)
      .refine((list) => new Set(list.map((a) => a.rank)).size === list.length),
  }),
  participant: z.strictObject({ displayName: name, birthDate: date, cycleId: id, mentorId: id.optional(), confirmNotDuplicate: z.boolean().optional() }),
  enroll: z.strictObject({ participantId: id, cycleId: id, mentorId: id }),
  attendance: noHomeCongregation(z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('ON_TIME'), date, prayer, ...placed, requestKey: z.uuid(), tappedAt }),
    z.strictObject({ kind: z.literal('QAZA'), date, prayer, requestKey: z.uuid(), tappedAt }),
  ]), (v) => v.kind === 'QAZA'),
  review: z.strictObject({ decision: z.enum(['ACCEPTED', 'REJECTED']), reason: reason.optional() })
    .refine((v) => v.decision === 'ACCEPTED' || v.reason, { path: ['reason'] }),
  qazaComplete: z.strictObject({ completedOn: date }),
  qazaReview: z.strictObject({ accepted: z.boolean() }),
  approveDay: z.strictObject({ date, requestIds: z.array(id).min(1).max(20) }),
  flag: z.strictObject({ reason }),
  decide: z.strictObject({ outcome: z.enum(['UPHELD', 'UNCLEAR', 'WRONG']), reason }),
  correct: noHomeCongregation(z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('VOID'), reason }),
    z.strictObject({ action: z.literal('AMEND'), reason, ...placed }),
  ]), (v) => v.action === 'VOID'),
  execute: z.strictObject({ phrase: z.string().max(20), reason }),
  restore: z.strictObject({ reason }),
};
