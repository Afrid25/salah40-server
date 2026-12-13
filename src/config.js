import { z } from 'zod';

const flag = z.enum(['true', 'false']).default('false').transform((v) => v === 'true');

const isTimeZone = (timeZone) => {
  try {
    return Boolean(new Intl.DateTimeFormat('en', { timeZone }));
  } catch {
    return false;
  }
};

/** A list separated by commas. */
const emails = z.string().default('').transform((v) => v.toLowerCase().split(',').map((e) => e.trim()).filter(Boolean)).pipe(z.array(z.email()));

const REQUIRED_IN_PRODUCTION = ['ADMIN_EMAILS', 'SMTP_URL', 'MAIL_FROM', 'CRON_SECRET', 'PROXY_SECRET'];

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  MONGODB_URI: z.string().min(1),
  APP_ORIGIN: z.url().transform((v) => new URL(v).origin),
  BETTER_AUTH_SECRET: z.string().min(32),
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  ADMIN_EMAILS: emails, // the only people who may be an Admin
  SMTP_URL: z.url({ protocol: /^smtps?$/ }).optional(),
  MAIL_FROM: z.string().min(1).optional(),
  CRON_SECRET: z.string().min(32).optional(), // proves the daily job is really ours
  PROXY_SECRET: z.string().min(32).optional(), // proves a request came through the website
  // Where the mosque is: each prayer may be recorded from its start there. The Admin may change it.
  PRAYER_LAT: z.coerce.number().min(-90).max(90).optional(),
  PRAYER_LNG: z.coerce.number().min(-180).max(180).optional(),
  TIME_ZONE: z.string().default('Asia/Dhaka').refine(isTimeZone, 'is not a time zone'),
  MINOR_REGISTRATION_ENABLED: flag,
  // How long each copy of the API reuses a cycle's top three. Ranking everyone costs up to a second of CPU.
  TOP_CACHE_SECONDS: z.coerce.number().int().min(0).max(3600).default(300),
}).superRefine((c, ctx) => {
  if (c.NODE_ENV !== 'production') return;
  for (const name of REQUIRED_IN_PRODUCTION) {
    if (!c[name]?.length) ctx.addIssue({ code: 'custom', path: [name], message: 'is required in production' });
  }
  for (const name of ['PRAYER_LAT', 'PRAYER_LNG']) {
    if (c[name] === undefined) ctx.addIssue({ code: 'custom', path: [name], message: 'is required in production' });
  }
  if (!c.APP_ORIGIN.startsWith('https://')) ctx.addIssue({ code: 'custom', path: ['APP_ORIGIN'], message: 'must be https in production' });
});

export function loadConfig(env = process.env) {
  // A name left empty in .env means the same as no name at all.
  const result = schema.safeParse(Object.fromEntries(Object.entries(env).filter(([, value]) => value !== '')));
  if (result.success) return Object.freeze(result.data);
  const problems = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
  throw new Error(`Invalid configuration:\n${problems.join('\n')}`);
}
