import { betterAuth } from 'better-auth';
import { mongodbAdapter } from 'better-auth/adapters/mongodb';
import { username } from 'better-auth/plugins';
import mongoose from 'mongoose';
import { checkPassword, hashPassword } from './crypto.js';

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
    disabledPaths: ['/sign-in/email', '/sign-up/email'],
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
