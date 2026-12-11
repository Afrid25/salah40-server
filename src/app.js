import { toNodeHandler } from 'better-auth/node';
import express from 'express';
import helmet from 'helmet';
import mongoose from 'mongoose';
import { createAuth } from './auth.js';
import { errorHandler, limiter, loadSession, sameOrigin } from './middleware/index.js';
import { notFound } from './errors.js';
import { adminRoutes } from './routes/admin.js';
import { campaignRoutes } from './routes/campaign.js';
import { meRoutes } from './routes/me.js';

const REQUESTS_PER_MINUTE = 600; // generous: a whole mosque may share one address

const AUTH = '/api/auth';
/** All of BetterAuth that this app uses. The rest, such as linking accounts or changing a username, does not exist. */
const AUTH_ROUTES = new Set(['GET /ok', 'GET /callback/google', 'POST /sign-in/username', 'POST /sign-in/social', 'POST /sign-out']);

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
  app.use(limiter(REQUESTS_PER_MINUTE, 60_000));
  app.use(sameOrigin(config.APP_ORIGIN));
  app.all(`${AUTH}/*splat`, onlyUsedAuthRoutes, toNodeHandler(auth)); // must come before express.json
  app.use(express.json({ limit: '50kb' }));
  app.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.use(loadSession(auth));
  app.use('/api/me', meRoutes());
  app.use('/api/admin', adminRoutes(config));
  app.use('/api', campaignRoutes(config));
  app.use(() => { throw notFound(); });
  app.use(errorHandler);
  return app;
}
