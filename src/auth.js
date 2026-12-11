import { betterAuth } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import { mongodbAdapter } from 'better-auth/adapters/mongodb';
import { username } from 'better-auth/plugins';
import mongoose from 'mongoose';
import { checkPassword, hashPassword } from './crypto.js';
import { auditUnknownGoogle, sessionGate } from './services/access.js';
import { assertNotLocked, settle } from './services/lockout.js';

const USERNAME_SIGN_IN = '/sign-in/username';
const CHILD_SESSION_SECONDS = 14 * 86_400;

/** Needs an open Mongoose connection, whose MongoDB client it shares. */
export function createAuth(config) {
  const { connection } = mongoose;
  return betterAuth({
    appName: 'Salah40',
    baseURL: config.APP_ORIGIN,
    secret: config.BETTER_AUTH_SECRET,
    database: mongodbAdapter(connection.db, { client: connection.getClient() }),
    plugins: [username()],
    // Children sign in by username only; nobody signs up or signs in by email.
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: 8,
      password: { hash: hashPassword, verify: ({ hash, password }) => checkPassword(hash, password) },
    },
    disabledPaths: ['/sign-in/email', '/sign-up/email', '/is-username-available'],
    onAPIError: { errorURL: `${config.APP_ORIGIN}/` }, // a broken Google return; the page reads ?error=
    databaseHooks: { session: { create: { before: sessionGate } } },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === USERNAME_SIGN_IN) await assertNotLocked(ctx.body?.username);
      }),
      after: createAuthMiddleware(async (ctx) => {
        const { returned } = ctx.context;
        if (ctx.path === USERNAME_SIGN_IN) await settle(ctx.body?.username, returned instanceof Error ? returned : null);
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
    // The default, 3 per 10 seconds, would lock out children sharing the mosque's Wi-Fi.
    rateLimit: {
      customRules: {
        '/sign-in/username': { window: 60, max: 60 },
        '/sign-in/social': { window: 60, max: 30 },
      },
    },
  });
}
