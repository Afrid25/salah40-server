import { z } from 'zod';
import { isDate } from '../domain/dates.js';
import { CONSENT_METHODS, LOCATIONS, PRAYERS } from '../domain/rules.js';

const id = z.string().regex(/^[0-9a-f]{24}$/i);
const date = z.string().refine(isDate);
const name = z.string().trim().min(1).max(100);
const reason = z.string().trim().min(3).max(500);
const longPassword = z.string().min(12).max(128);
const childPassword = z.string().min(8).max(128);
const prayer = z.enum(PRAYERS);
const placed = { location: z.enum(LOCATIONS), congregation: z.boolean() };

/** Congregation means mosque congregation, so it is refused for home prayers. */
const noHomeCongregation = (schema, exempt = () => false) =>
  schema.refine((v) => exempt(v) || v.location === 'MOSQUE' || !v.congregation, { path: ['congregation'] });

export const schemas = {
  login: z.strictObject({ accountType: z.enum(['USER', 'MENTOR', 'ADMIN']), loginId: z.string().min(1).max(200), password: z.string().min(1).max(128) }),
  acceptInvite: z.strictObject({ token: z.string().min(20).max(100), password: longPassword }),
  activate: z.strictObject({ participantCode: z.string().max(20), code: z.string().max(20), password: childPassword }),
  registerTracker: z.strictObject({ email: z.email().max(200), name, birthDate: date, password: longPassword }),
  code: z.strictObject({ code: z.string().min(6).max(20) }),
  forgot: z.strictObject({ email: z.email().max(200) }),
  mfaReplace: z.strictObject({ password: z.string().min(1).max(128), code: z.string().min(6).max(20) }),
  mfaRecover: z.strictObject({ token: z.string().min(20).max(100), password: z.string().min(1).max(128) }),
  approveRecovery: z.strictObject({ code: z.string().regex(/^\d{6}$/), reason, identityChecked: z.literal(true) }),
  consent: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('GRANTED'), method: z.enum(CONSENT_METHODS), consentDate: date, verified: z.literal(true) }),
    z.strictObject({ status: z.literal('WITHDRAWN'), reason }),
  ]),
  publicName: z.strictObject({ publicName: z.string().trim().min(1).max(30).nullable() }),
  rename: z.strictObject({ displayName: name }),
  language: z.strictObject({ language: z.enum(['bn', 'en']) }),
  mentor: z.strictObject({ email: z.email().max(200), name }),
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
  reassign: z.strictObject({ mentorId: id }),
  attendance: noHomeCongregation(z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('ON_TIME'), date, prayer, ...placed, requestKey: z.uuid() }),
    z.strictObject({ kind: z.literal('QAZA'), date, prayer, requestKey: z.uuid() }),
  ]), (v) => v.kind === 'QAZA'),
  review: z.strictObject({ decision: z.enum(['ACCEPTED', 'REJECTED']), reason: reason.optional() })
    .refine((v) => v.decision === 'ACCEPTED' || v.reason, { path: ['reason'] }),
  qazaComplete: z.strictObject({ completedOn: date }),
  qazaReview: z.strictObject({ accepted: z.boolean() }),
  flag: z.strictObject({ reason }),
  decide: z.strictObject({ outcome: z.enum(['UPHELD', 'UNCLEAR', 'WRONG']), reason }),
  correct: noHomeCongregation(z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('VOID'), reason }),
    z.strictObject({ action: z.literal('AMEND'), reason, ...placed }),
  ]), (v) => v.action === 'VOID'),
  execute: z.strictObject({ phrase: z.string().max(20), reason }),
  restore: z.strictObject({ reason }),
  personal: noHomeCongregation(z.strictObject({ date, prayer, ...placed })),
};
