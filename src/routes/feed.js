import { Router } from 'express';
import { isDate, todayIn } from '../domain/dates.js';
import { FUNDS } from '../domain/funds.js';
import { badRequest } from '../errors.js';
import { allow, body } from '../middleware/index.js';
import * as funds from '../services/funds.js';
import * as notices from '../services/notices.js';
import { todayCounts } from '../services/roster.js';
import { ok } from './http.js';
import { schemas } from './schemas.js';

const people = allow('ADMIN', 'MENTOR', 'PARTICIPANT');
const staff = allow('ADMIN', 'MENTOR');

/** The optional `from` and `to` days and whether gifts with no day are kept (they are, unless `includeUndated=false`). */
function rangeOf(query) {
  const { from, to, includeUndated } = query;
  for (const day of [from, to]) if (day !== undefined && !(typeof day === 'string' && isDate(day))) throw badRequest('INVALID_INPUT');
  if (includeUndated !== undefined && !['true', 'false'].includes(includeUndated)) throw badRequest('INVALID_INPUT', ['includeUndated']);
  return { from, to, isUndatedIncluded: includeUndated !== 'false' };
}

/** One fund, as a ledger needs. */
function fundRangeOf(query) {
  if (!FUNDS.includes(query.fund)) throw badRequest('INVALID_INPUT', ['fund']);
  return { fund: query.fund, ...rangeOf(query) };
}

/** What every signed-in person sees on their home: today's counts, the notices and each fund's totals. Who gave what is for staff only. */
export function feedRoutes(config) {
  const r = Router();
  r.get('/feed/today-counts', people, async (req, res) => ok(res, await todayCounts(config, req.user.role !== 'PARTICIPANT')));
  r.get('/feed/notices', people, async (_req, res) => ok(res, await notices.current(todayIn(config.TIME_ZONE))));
  r.get('/feed/funds', people, async (req, res) => ok(res, await funds.summary({ withRecent: req.user.role !== 'PARTICIPANT' })));
  r.get('/feed/funds/entries', staff, async (req, res) => {
    const { fund } = req.query;
    if (fund !== undefined && !FUNDS.includes(fund)) throw badRequest('INVALID_INPUT', ['fund']);
    ok(res, await funds.report(fund ? [fund] : FUNDS, rangeOf(req.query)));
  });
  return r;
}

/** The Admin's side: add to the ledger, reverse an entry, read it and export it, and keep notices. */
export function adminFeedRoutes(config) {
  const r = Router();
  const admin = allow('ADMIN');
  const today = () => todayIn(config.TIME_ZONE);
  r.get('/funds', admin, async (_req, res) => ok(res, await funds.summary({ withRecent: true })));
  r.get('/funds/ledger', admin, async (req, res) => {
    const { fund, ...range } = fundRangeOf(req.query);
    ok(res, await funds.ledger(fund, range));
  });
  r.get('/funds/ledger.csv', admin, async (req, res) => {
    const range = fundRangeOf(req.query);
    res.attachment(`salah40-${range.fund.toLowerCase()}-ledger.csv`).type('text/csv').send(funds.ledgerCsv((await funds.ledger(range.fund, range)).toReversed()));
  });
  r.post('/funds/entries', admin, body(schemas.fundEntry), async (req, res) => {
    const { entry, balanceAfter, isNegative } = await funds.addEntry(req.user, req.body);
    ok(res, { id: entry.id, balanceAfter, isNegative });
  });
  r.post('/funds/entries/:id/reverse', admin, body(schemas.fundReversal), async (req, res) => {
    ok(res, { id: (await funds.reverseEntry(req.user, req.params.id, req.body.reason, today())).id });
  });
  r.get('/notices', admin, async (_req, res) => ok(res, await notices.all(today())));
  r.post('/notices', admin, body(schemas.notice), async (req, res) => ok(res, { id: (await notices.create(req.user, req.body)).id }));
  r.put('/notices/:id', admin, body(schemas.noticeChange), async (req, res) => { await notices.update(req.user, req.params.id, req.body); ok(res); });
  r.delete('/notices/:id', admin, async (req, res) => { await notices.remove(req.user, req.params.id); ok(res); });
  return r;
}
