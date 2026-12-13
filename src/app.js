import { toNodeHandler } from 'better-auth/node';
import express from 'express';
import helmet from 'helmet';
import mongoose from 'mongoose';
import { createAuth, evenResets } from './auth.js';
import { bodyLimit, errorHandler, fromWebsite, limiter, loadSession, sameOrigin } from './middleware/index.js';
import { notFound } from './errors.js';
import { adminRoutes } from './routes/admin.js';
import { campaignRoutes } from './routes/campaign.js';
import { cronRoutes } from './routes/cron.js';
import { meRoutes } from './routes/me.js';

const MINUTE = 60_000;
/**
 * Per address, and generous: a whole mosque shares one Wi-Fi. Opening the app takes about 12 requests,
 * so `all` lets some 150 children open it in the same minute, and `signIn` lets a class sign in
 * together. Guessing passwords is stopped per account by the lockout, not here.
 */
const LIMITS = { all: [2000, MINUTE], signIn: [150, MINUTE], google: [30, MINUTE], reset: [10, 15 * MINUTE], cron: [10, MINUTE] };

const BODY_KB = 50;
const AUTH = '/api/auth';
/** All of BetterAuth that this app uses. The rest, such as linking accounts or changing a username, does not exist. */
const AUTH_ROUTES = new Set(['GET /ok', 'GET /callback/google',
  'POST /sign-in/username', 'POST /sign-in/email', 'POST /sign-in/social', 'POST /sign-out',
  'POST /request-password-reset', 'POST /reset-password',
]);

function onlyUsedAuthRoutes(req, _res, next) {
  if (!AUTH_ROUTES.has(`${req.method} ${req.path.slice(AUTH.length)}`)) throw notFound();
  next();
}

export function createApp({ config }) {
  const app = express();
  const auth = createAuth(config);
  app.set('trust proxy', 'loopback');
  app.use(helmet());
  app.get('/api/health', (_req, res) => {
    const up = mongoose.connection.readyState === 1;
    res.status(up ? 200 : 503).json({ success: up });
  });
  app.use('/api/cron', limiter('cron', ...LIMITS.cron), cronRoutes(config));
  app.use(fromWebsite(config.PROXY_SECRET));
  app.use(limiter('all', ...LIMITS.all));
  app.post([`${AUTH}/sign-in/username`, `${AUTH}/sign-in/email`], limiter('sign-in', ...LIMITS.signIn));
  app.post(`${AUTH}/sign-in/social`, limiter('google', ...LIMITS.google));
  app.post([`${AUTH}/request-password-reset`, `${AUTH}/reset-password`], limiter('reset', ...LIMITS.reset));
  app.use(sameOrigin(config.APP_ORIGIN));
  app.use(AUTH, bodyLimit(BODY_KB * 1024), (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.all(`${AUTH}/*splat`, onlyUsedAuthRoutes, toNodeHandler(evenResets(auth))); // must come before express.json
  app.use(express.json({ limit: `${BODY_KB}kb` }));
  app.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.use(loadSession(auth, config));
  app.use('/api/me', meRoutes());
  app.use('/api/admin', adminRoutes(config, auth));
  app.use('/api', campaignRoutes(config));
  app.use(() => { throw notFound(); });
  app.use(errorHandler);
  return app;
}
