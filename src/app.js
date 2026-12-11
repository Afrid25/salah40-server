import { toNodeHandler } from 'better-auth/node';
import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';
import mongoose from 'mongoose';
import { createAuth } from './auth.js';
import { csrf, errorHandler, limiter, loadSession } from './middleware/index.js';
import { notFound } from './errors.js';
import { authRoutes, me } from './routes/auth.js';
import { adminRoutes } from './routes/admin.js';
import { campaignRoutes } from './routes/campaign.js';

const REQUESTS_PER_MINUTE = 600; // generous: a whole mosque may share one address

export function createApp({ config, mailer }) {
  const app = express();
  app.set('trust proxy', 'loopback');
  app.use(helmet());
  app.get('/api/health', (_req, res) => {
    const up = mongoose.connection.readyState === 1;
    res.status(up ? 200 : 503).json({ success: up });
  });
  app.use(limiter(REQUESTS_PER_MINUTE, 60_000));
  app.all('/api/auth/*splat', toNodeHandler(createAuth(config))); // must come before express.json
  app.use(express.json({ limit: '50kb' }), cookieParser());
  app.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.use(loadSession, csrf);
  app.get('/api/me', me);
  app.use('/api/legacy-auth', authRoutes(config, mailer));
  app.use('/api/admin', adminRoutes(config, mailer));
  app.use('/api', campaignRoutes(config));
  app.use(() => { throw notFound(); });
  app.use(errorHandler);
  return app;
}
