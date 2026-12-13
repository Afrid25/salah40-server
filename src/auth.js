import { betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { mongodbAdapter } from 'better-auth/adapters/mongodb';
import { username } from 'better-auth/plugins';
import mongoose from 'mongoose';
import { checkPassword, hashPassword } from './crypto.js';
import { CHILD_EMAIL_DOMAIN } from './domain/rules.js';
import { auditUnknownGoogle, sessionGate } from './services/access.js';
import { assertNotLocked, settle } from './services/lockout.js';
import { afterReset, RESET_SECONDS, resetSender } from './services/passwords.js';
import { withinLimit } from './services/rate.js';

const RESETS_PER_HOUR = 3; // for one address
/** Longer than sending an email usually takes, so every reset request takes the same time. */
export const RESET_ANSWER_MS = 4000;
const CHILD_SESSION_SECONDS = 14 * 86_400;

/** What someone typed to sign in with a password, or undefined when they are doing something else. */
const loginOf = ({ path, body }) => ({ '/sign-in/username': body?.username, '/sign-in/email': body?.email })[path];

/** A child's hidden email is never a way in. Refused exactly like a wrong password. */
async function refuseHiddenEmail({ path, body }) {
  if (path !== '/sign-in/email' || !String(body?.email).trim().toLowerCase().endsWith(CHILD_EMAIL_DOMAIN)) return;
  await checkPassword(null, String(body.password));
  throw new APIError('UNAUTHORIZED', { code: 'INVALID_EMAIL_OR_PASSWORD' });
}

/** Counted for any address, so a refusal says nothing about whether it has an account. */
async function limitResets({ path, body }) {
  if (path !== '/request-password-reset') return;
  const allowed = await withinLimit(`reset|${String(body?.email).toLowerCase()}`, RESETS_PER_HOUR, 3_600_000);
  if (!allowed) throw new APIError('TOO_MANY_REQUESTS', { code: 'TOO_MANY_REQUESTS' });
}

/**
 * BetterAuth's handler, except that a reset request is answered only after its email has gone and
 * never sooner than RESET_ANSWER_MS, so the time taken does not say whether the address has an account.
 * A serverless host may stop as soon as it has answered, so the email cannot wait until after.
 */
export const evenResets = (auth) => async (request) => {
  const answerAt = Date.now() + RESET_ANSWER_MS;
  const response = await auth.handler(request);
  if (new URL(request.url).pathname.endsWith('/request-password-reset')) {
    await new Promise((resolve) => { setTimeout(resolve, answerAt - Date.now()); });
  }
  return response;
};

/** Needs an open Mongoose connection, whose MongoDB client it shares. */
export function createAuth(config) {
  const { connection } = mongoose;
  return betterAuth({
    appName: 'Salah40',
    baseURL: config.APP_ORIGIN,
    secret: config.BETTER_AUTH_SECRET,
    database: mongodbAdapter(connection.db, { client: connection.getClient() }),
    plugins: [username()],
    // Nobody signs up. Children use a username; Admins and mentors may use email. The gate decides who.
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: 8,
      resetPasswordTokenExpiresIn: RESET_SECONDS,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: resetSender(config),
      onPasswordReset: afterReset,
      password: { hash: hashPassword, verify: ({ hash, password }) => checkPassword(hash, password) },
    },
    disabledPaths: ['/sign-up/email', '/is-username-available'],
    verification: { storeIdentifier: { default: 'plain', overrides: { 'reset-password:': 'hashed' } } }, // a stolen database opens no account
    onAPIError: { errorURL: `${config.APP_ORIGIN}/` }, // a broken Google return; the page reads ?error=
    databaseHooks: { session: { create: { before: sessionGate(config) } } },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        await assertNotLocked(loginOf(ctx));
        await refuseHiddenEmail(ctx);
        await limitResets(ctx);
      }),
      after: createAuthMiddleware(async (ctx) => {
        const { returned } = ctx.context;
        await settle(loginOf(ctx), returned instanceof Error ? returned : null);
        await auditUnknownGoogle(ctx);
      }),
    },
    socialProviders: {
      google: {
        clientId: config.GOOGLE_CLIENT_ID,
        clientSecret: config.GOOGLE_CLIENT_SECRET,
        disableSignUp: true, // only people the Admin added beforehand
        disableIdTokenSignIn: true,
        prompt: 'select_account', // phones are shared
      },
    },
    user: {
      additionalFields: {
        role: { type: ['ADMIN', 'MENTOR', 'PARTICIPANT'], required: false, input: false },
        status: { type: ['INVITED', 'ACTIVE', 'SUSPENDED'], required: false, input: false, defaultValue: 'INVITED' },
      },
    },
    session: {
      expiresIn: CHILD_SESSION_SECONDS,
      disableSessionRefresh: true,
      cookieCache: { enabled: false }, // revoking must work at once
    },
    logger: { level: 'warn', log: (level, message) => console.warn(JSON.stringify({ level, event: 'auth', message })) }, // never the details
    rateLimit: { enabled: false }, // app.js has its own, shared by every copy of the API
  });
}
