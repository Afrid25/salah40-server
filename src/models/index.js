import mongoose from 'mongoose';
import { ENTRY_TYPES, FUNDS, MAX_DONOR, MAX_NOTE, NOTICE_BODY_MAX, NOTICE_TITLE_MAX } from '../domain/funds.js';
import { LOCATIONS, PRAYERS } from '../domain/rules.js';
import { REPORT_DESCRIPTION_MAX, REPORT_NAME_MAX, REPORT_STATUSES } from '../domain/weeklyReports.js';

const { Schema, model } = mongoose;
const id = (ref) => ({ type: Schema.Types.ObjectId, ref });
const req = (type, extra) => ({ type, required: true, ...extra });
const oneOf = (values, extra) => ({ type: String, enum: values, ...extra });
const make = (name, fields, indexes = []) => {
  const schema = new Schema(fields, { timestamps: true });
  for (const [keys, options] of indexes) schema.index(keys, options);
  return model(name, schema);
};

// --- People. These are BetterAuth's own collections, read and written here too. It builds their unique indexes itself.
const owned = (name, collection, fields) => model(name, new Schema(fields, { timestamps: true, collection }));

export const User = owned('User', 'user', {
  role: req(String, { enum: ['ADMIN', 'MENTOR', 'PARTICIPANT'] }),
  status: oneOf(['INVITED', 'ACTIVE', 'SUSPENDED'], { default: 'INVITED' }),
  name: req(String),
  email: req(String), // lower case; a child's is hidden and unusable
  emailVerified: { type: Boolean, default: false },
  username: String, // children only
  displayUsername: String,
  image: String,
  language: oneOf(['bn', 'en'], { default: 'bn' }),
  participantId: id('Participant'),
});

export const Session = owned('Session', 'session', {
  userId: { ...id('User'), required: true },
  token: req(String),
  expiresAt: req(Date, { expires: 0 }),
  ipAddress: String,
  userAgent: String,
});

/** Email-verification and password-reset tokens. BetterAuth only sweeps expired ones when it happens to read, so the database drops them itself. */
export const Verification = owned('Verification', 'verification', {
  identifier: req(String),
  value: req(String),
  expiresAt: req(Date, { expires: 0 }),
});

/** How a user signs in: 'google', or 'credential' with a password. */
export const Account = owned('Account', 'account', {
  userId: { ...id('User'), required: true },
  providerId: req(String),
  accountId: req(String),
  password: String,
});

/** Failed sign-ins per username or email, whether or not it exists, so a lock reveals nothing. */
export const SignInLock = make('SignInLock', {
  key: req(String, { unique: true }), // a hash of it
  failures: req(Number),
  expiresAt: req(Date, { expires: 0 }),
});

/** Uses within a time window, such as requests from one address. */
export const RateCount = make('RateCount', {
  key: req(String, { unique: true }), // a hash
  count: req(Number),
  expiresAt: req(Date, { expires: 0 }),
});

/** Who the Admin allows to be a mentor. Revoking changes this row; the user and their history stay. */
export const MentorAuthorization = make('MentorAuthorization', {
  userId: { ...id('User'), required: true, unique: true },
  email: req(String, { unique: true }),
  status: req(String, { enum: ['AUTHORIZED', 'SUSPENDED', 'REVOKED'] }),
  authorizedBy: id('User'),
  authorizedAt: Date,
});

export const Participant = make('Participant', {
  code: req(String, { unique: true }),
  displayName: req(String),
  birthDate: req(String),
  // Shown to other participants. The code above is a login name, so it never is.
  publicCode: req(String, { unique: true }),
  publicName: String, // a nickname the Admin approved
  createdBy: id('User'),
  userId: id('User'),
  archivedAt: Date,
}, [[{ userId: 1 }, { unique: true, partialFilterExpression: { userId: { $type: 'objectId' } } }], [{ displayName: 1, birthDate: 1 }]]);

// --- Campaign
export const Series = make('Series', {
  name: req(String),
  timeZone: req(String),
  pauseNext: { type: Boolean, default: false },
});

export const Cycle = make('Cycle', {
  seriesId: { ...id('Series'), required: true },
  number: req(Number),
  startDate: req(String),
  endDate: req(String),
  awards: [{ _id: false, rank: Number, title: String }],
  // The ranking rules in force when the cycle started; unset until then.
  rulesVersion: Number,
  finalizedAt: Date,
}, [[{ seriesId: 1, number: 1 }, { unique: true }]]);

export const Enrollment = make('Enrollment', {
  participantId: { ...id('Participant'), required: true },
  cycleId: { ...id('Cycle'), required: true },
  mentorId: { ...id('User'), required: true },
  enrolledOn: req(String),
  // Every attendance write bumps this and finalizing sets closedAt, so the two always conflict.
  writes: { type: Number, default: 0 },
  closedAt: Date,
}, [[{ participantId: 1, cycleId: 1 }, { unique: true }], [{ mentorId: 1, cycleId: 1 }], [{ cycleId: 1, _id: -1 }]]); // the last: a cycle's roster, newest first

// --- Attendance: original submissions are never edited, only their status
const slot = { enrollmentId: { ...id('Enrollment'), required: true }, prayer: req(String, { enum: PRAYERS }) };

export const AttendanceRequest = make('AttendanceRequest', {
  ...slot,
  date: req(String),
  kind: req(String, { enum: ['ON_TIME', 'QAZA'] }),
  location: oneOf([...LOCATIONS, null]),
  congregation: Boolean,
  source: req(String, { enum: ['PARTICIPANT', 'MENTOR'] }),
  submittedBy: { ...id('User'), required: true },
  submittedOn: req(String),
  late: req(Boolean),
  requestKey: req(String),
  status: req(String, { enum: ['PENDING', 'ACCEPTED', 'REJECTED'] }),
  reviewedBy: id('User'),
  reason: String,
}, [
  [{ enrollmentId: 1, date: 1, prayer: 1 }, { unique: true, partialFilterExpression: { status: 'PENDING' } }],
  [{ submittedBy: 1, requestKey: 1 }, { unique: true }],
  [{ status: 1, enrollmentId: 1 }],
]);

export const PrayerRecord = make('PrayerRecord', {
  ...slot,
  date: req(String),
  kind: req(String, { enum: ['ON_TIME', 'QAZA'] }),
  location: oneOf([...LOCATIONS, null]),
  congregation: Boolean,
  verification: req(String, { enum: ['VERIFIED', 'VOIDED'] }),
  source: req(String),
  submittedBy: id('User'),
  verifiedBy: id('User'),
  submittedOn: req(String),
  late: req(Boolean),
  requestId: id('AttendanceRequest'),
  history: [Schema.Types.Mixed],
}, [[{ enrollmentId: 1, date: 1, prayer: 1 }, { unique: true }]]);

export const QazaRecord = make('QazaRecord', {
  ...slot,
  originalDate: req(String),
  status: req(String, { enum: ['DUE', 'COMPLETION_PENDING', 'COMPLETED', 'VOIDED'] }),
  completedOn: String,
  submittedOn: String,
  submittedBy: id('User'),
  verifiedBy: id('User'),
}, [[{ enrollmentId: 1, originalDate: 1, prayer: 1 }, { unique: true }], [{ status: 1, enrollmentId: 1 }]]);

export const Milestone = make('Milestone', {
  enrollmentId: { ...id('Enrollment'), required: true },
  firstDate: req(String),
  lastDate: req(String),
  runLength: req(Number),
  status: oneOf(['EARNED', 'REVOKED'], { default: 'EARNED' }),
  shownAt: Date,
}, [[{ enrollmentId: 1, firstDate: 1 }, { unique: true }]]);

export const Review = make('Review', {
  recordId: { ...id('PrayerRecord'), required: true },
  cycleId: { ...id('Cycle'), required: true },
  kind: req(String, { enum: ['SPOT_CHECK', 'FLAG'] }),
  status: oneOf(['OPEN', 'DECIDED'], { default: 'OPEN' }),
  flagReason: String,
  outcome: oneOf(['UPHELD', 'UNCLEAR', 'WRONG']),
  decisionReason: String,
  decidedBy: id('User'),
}, [[{ cycleId: 1, status: 1 }]]);

// --- Results
export const RankingSnapshot = make('RankingSnapshot', {
  cycleId: { ...id('Cycle'), required: true, unique: true },
  rulesVersion: req(Number),
  entries: [Schema.Types.Mixed],
});

// --- Money and notices. A fund's entries are only ever added: a mistake is answered by a reversing entry.
export const FundEntry = make('FundEntry', {
  fund: req(String, { enum: FUNDS }),
  type: req(String, { enum: ENTRY_TYPES }),
  // Money out always has an amount and a day. Money in may be an item with no amount, or a gift on an unknown day.
  // A reversal copies its original, so it follows the original's rules: only a fresh OUT must have them.
  amount: { type: Number, min: 1, validate: Number.isInteger, required() { return this.type === 'OUT' && !this.reversesId; } },
  date: { type: String, default: null, required() { return this.type === 'OUT'; } },
  note: { type: String, maxlength: MAX_NOTE, default: '' }, // for money in, what was given
  donorName: { type: String, trim: true, maxlength: MAX_DONOR }, // absent on entries from before names were kept
  isAnonymous: { type: Boolean, default: false }, // the Admin still sees the name; everyone else sees none
  createdBy: { ...id('User'), required: true },
  reversesId: id('FundEntry'),
}, [
  [{ fund: 1, date: -1, createdAt: -1 }],
  [{ reversesId: 1 }, { unique: true, partialFilterExpression: { reversesId: { $type: 'objectId' } } }], // reversed once, at most
]);

export const Notice = make('Notice', {
  title: req(String, { maxlength: NOTICE_TITLE_MAX }),
  body: req(String, { maxlength: NOTICE_BODY_MAX }),
  expiresOn: String, // the last day it shows, or none
  isPinned: { type: Boolean, default: false },
  createdBy: { ...id('User'), required: true },
}, [[{ isPinned: -1, createdAt: -1 }]]);

/** The weekly report's input only. The image and PDF are made in the browser and never stored. */
export const WeeklyReport = make('WeeklyReport', {
  startDate: req(String),
  endDate: req(String),
  items: [new Schema({ name: req(String, { maxlength: REPORT_NAME_MAX }), description: { type: String, maxlength: REPORT_DESCRIPTION_MAX, default: '' } }, { _id: false })],
  status: oneOf(REPORT_STATUSES, { default: 'draft' }),
  createdBy: { ...id('User'), required: true },
}, [[{ status: 1, startDate: -1 }]]);

// --- Settings the Admin may change. One document per setting, named by its _id.
export const Setting = model('Setting', new Schema({ _id: String, value: Schema.Types.Mixed, updatedBy: id('User') }, { timestamps: true }));

// --- Safety
export const DeletionRequest = make('DeletionRequest', {
  adminId: { ...id('User'), required: true },
  targetType: req(String, { enum: ['PARTICIPANT'] }),
  targetId: req(Schema.Types.ObjectId),
  targetVersion: req(Date),
  state: oneOf(['PREVIEWED', 'ACKNOWLEDGED', 'EXECUTED'], { default: 'PREVIEWED' }),
  expiresAt: req(Date),
});

export const AuditLog = make('AuditLog', {
  actorId: id('User'),
  actorRole: String,
  action: req(String),
  outcome: oneOf(['OK', 'REFUSED'], { default: 'OK' }),
  cycleId: id('Cycle'),
  targetId: String,
  reason: String,
  details: Schema.Types.Mixed, // codes and IDs only; never names, emails or secrets
}, [[{ createdAt: -1 }], [{ targetId: 1, createdAt: -1 }], [{ action: 1, createdAt: -1 }]]);
