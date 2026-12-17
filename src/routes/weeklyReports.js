import { Router } from 'express';
import { allow, body, idParam } from '../middleware/index.js';
import * as reports from '../services/weeklyReports.js';
import { ok } from './http.js';
import { schemas } from './schemas.js';

/** Mentors and the Admin read reports; only the Admin writes them. A child gets 403. */
export function weeklyReportRoutes() {
  const r = Router();
  r.param('id', idParam);
  const staff = allow('ADMIN', 'MENTOR');
  const admin = allow('ADMIN');
  r.get('/weekly-reports', staff, async (req, res) => ok(res, await reports.list(req.user)));
  r.get('/weekly-reports/:id', staff, async (req, res) => ok(res, await reports.get(req.user, req.params.id)));
  r.post('/weekly-reports', admin, body(schemas.weeklyReport), async (req, res) => ok(res, { id: (await reports.create(req.user, req.body)).id }));
  r.put('/weekly-reports/:id', admin, body(schemas.weeklyReport), async (req, res) => { await reports.update(req.user, req.params.id, req.body); ok(res); });
  r.delete('/weekly-reports/:id', admin, async (req, res) => { await reports.remove(req.user, req.params.id); ok(res); });
  return r;
}
