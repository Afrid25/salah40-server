import { Router } from 'express';
import { buildIndexes } from '../db.js';
import { unauthorized } from '../errors.js';
import { sameSecret } from '../secrets.js';
import { catchUp } from '../services/daily.js';
import { ok } from './http.js';

/** Vercel Cron sends GET with "Authorization: Bearer <CRON_SECRET>"; POST with X-Cron-Secret does the same. */
export function cronRoutes(config) {
  const r = Router();
  const daily = async (req, res) => {
    const given = req.get('x-cron-secret') ?? req.get('authorization')?.replace(/^Bearer /, '');
    if (!sameSecret(given, config.CRON_SECRET)) throw unauthorized();
    await buildIndexes(); // so a new version's indexes exist within a day
    await catchUp(config);
    ok(res);
  };
  r.get('/daily', daily);
  r.post('/daily', daily);
  return r;
}
