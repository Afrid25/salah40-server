import { z } from 'zod';

const flag = z.enum(['true', 'false']).default('false').transform((v) => v === 'true');
const optional = z.string().optional().transform((v) => v || undefined);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  MONGODB_URI: z.string().min(1),
  APP_ORIGIN: z.url().transform((v) => new URL(v).origin),
  ENCRYPTION_KEY: z.string().regex(/^[0-9a-f]{64}$/i, 'must be 64 hex characters'),
  BETTER_AUTH_SECRET: z.string().min(32),
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  SMTP_URL: optional,
  MAIL_FROM: z.string().default('Salah40 <no-reply@example.com>'),
  TIME_ZONE: z.string().default('Asia/Dhaka'),
  AUTH_RATE_LIMIT: z.coerce.number().int().positive().default(30),
  MINOR_REGISTRATION_ENABLED: flag,
  TRACKER_REGISTRATION_ENABLED: flag,
}).superRefine((c, ctx) => {
  if (c.NODE_ENV !== 'production') return;
  if (!c.SMTP_URL) ctx.addIssue({ code: 'custom', path: ['SMTP_URL'], message: 'required in production' });
  if (!c.APP_ORIGIN.startsWith('https://')) ctx.addIssue({ code: 'custom', path: ['APP_ORIGIN'], message: 'must be https in production' });
});

export function loadConfig(env = process.env) {
  const result = schema.safeParse(env);
  if (result.success) return Object.freeze(result.data);
  const problems = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
  throw new Error(`Invalid configuration:\n${problems.join('\n')}`);
}
