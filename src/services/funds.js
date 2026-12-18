import { FundEntry } from '../models/index.js';
import { FUNDS, MAX_LISTED, RECENT_ENTRIES } from '../domain/funds.js';
import { conflict, notFound, unprocessable } from '../errors.js';
import { audit, inTx } from './audit.js';

/**
 * Which entries count: not a reversal, and not one that was reversed (the two cancel, so neither is a gift
 * or an expense). Optionally only those dated within [from, to], with or without the ones whose day is unknown.
 */
async function counted(funds, { from, to, isUndatedIncluded = true } = {}) {
  const reversed = await FundEntry.distinct('reversesId', { fund: { $in: funds }, reversesId: { $ne: null } });
  const day = from || to
    ? { $or: [{ date: { ...(from && { $gte: from }), ...(to && { $lte: to }) } }, ...(isUndatedIncluded ? [{ date: null }] : [])] }
    : {};
  return { fund: { $in: funds }, reversesId: null, _id: { $nin: reversed }, ...day };
}

const isItem = { $and: [{ $eq: ['$type', 'IN'] }, { $eq: [{ $type: '$amount' }, 'missing'] }] };

/** Cash in, cash out, what is left, and how many gifts were items with no amount. Always worked out, never stored. */
async function totals(match) {
  const [row] = await FundEntry.aggregate([
    { $match: match },
    {
      $group: {
        _id: null,
        cashIn: { $sum: { $cond: [{ $eq: ['$type', 'IN'] }, { $ifNull: ['$amount', 0] }, 0] } },
        cashOut: { $sum: { $cond: [{ $eq: ['$type', 'OUT'] }, '$amount', 0] } },
        itemCount: { $sum: { $cond: [isItem, 1, 0] } },
      },
    },
  ]);
  const { cashIn = 0, cashOut = 0, itemCount = 0 } = row ?? {};
  return { cashIn, cashOut, balance: cashIn - cashOut, itemCount };
}

/** A gift as everyone but the Admin may see it: an anonymous giver has no name here. */
const publicGift = (e) => ({
  _id: e._id, fund: e.fund, date: e.date ?? null, amount: e.amount ?? null, note: e.note,
  isAnonymous: Boolean(e.isAnonymous), donorName: e.isAnonymous ? null : e.donorName ?? null,
});

const GIFTS = { type: 'IN' };

/** The gifts counted for `funds`, oldest day first and the ones with no day last, with their totals. Names are hidden if asked. */
export async function report(funds, range) {
  const match = await counted(funds, range);
  const [rows, sums] = await Promise.all([
    FundEntry.find({ ...match, ...GIFTS }).sort({ date: 1, createdAt: 1 }).limit(MAX_LISTED).select('fund date amount note donorName isAnonymous').lean(),
    totals(match),
  ]);
  const undated = rows.filter((e) => !e.date);
  return { entries: [...rows.filter((e) => e.date), ...undated].map(publicGift), totals: sums };
}

/**
 * Each fund's totals and when it last changed, in one aggregation each. The totals are for everyone signed in;
 * with `withRecent`, a mentor or the Admin also gets the latest gifts (names hidden if asked). Read only.
 */
export async function summary({ withRecent = false } = {}) {
  return Promise.all(FUNDS.map(async (fund) => {
    const match = await counted([fund]);
    const [sums, last, recent] = await Promise.all([
      totals(match),
      FundEntry.findOne({ fund }).sort({ createdAt: -1 }).select('createdAt').lean(),
      withRecent ? FundEntry.find({ ...match, ...GIFTS }).sort({ createdAt: -1 }).limit(RECENT_ENTRIES).select('fund date amount note donorName isAnonymous').lean() : [],
    ]);
    return { fund, ...sums, updatedAt: last?.createdAt ?? null, ...(withRecent && { recent: recent.map(publicGift) }) };
  }));
}

/**
 * A fund's entries with the balance after each, oldest first so the balance can run, optionally only
 * those dated within [from, to]. The balance always counts everything before, not just what is shown.
 */
export async function ledger(fund, { from, to, isUndatedIncluded = true } = {}) {
  const all = await FundEntry.find({ fund }).sort({ date: 1, createdAt: 1 }).select('-__v').lean();
  let balance = 0;
  const rows = all.map((e) => {
    balance += (e.type === 'IN' ? 1 : -1) * (e.amount ?? 0);
    return { ...e, balanceAfter: balance };
  });
  const reversed = new Set(rows.filter((e) => e.reversesId).map((e) => String(e.reversesId)));
  const isShown = (e) => (e.date ? (!from || e.date >= from) && (!to || e.date <= to) : isUndatedIncluded || !(from || to));
  return rows
    .filter(isShown)
    .map((e) => ({ ...e, isReversed: reversed.has(String(e._id)) }))
    .reverse();
}

/** The balance a fund would have after this entry, to warn when it would go below zero. */
const after = async (fund, type, amount = 0) => (await totals(await counted([fund]))).balance + (type === 'IN' ? amount : -amount);

export async function addEntry(admin, { fund, type, amount, date, note, donorName, isAnonymous }) {
  const balanceAfter = await after(fund, type, amount);
  const entry = await inTx(async (session) => {
    const [saved] = await FundEntry.create([{ fund, type, amount, date, note, donorName, isAnonymous, createdBy: admin._id }], { session });
    await audit(admin, 'FUND_ENTRY_ADDED', { targetId: saved.id, details: { fund, type, amount, date } }, session);
    return saved;
  });
  return { entry, balanceAfter, isNegative: balanceAfter < 0 };
}

/** Entries cannot be edited or deleted. This adds the opposite entry, linked to the first, and says why. */
export async function reverseEntry(admin, entryId, reason, today) {
  return inTx(async (session) => {
    const original = await FundEntry.findById(entryId).session(session);
    if (!original) throw notFound();
    if (original.reversesId) throw unprocessable('CANNOT_REVERSE_A_REVERSAL');
    if (await FundEntry.exists({ reversesId: original._id }).session(session)) throw conflict('ALREADY_REVERSED');
    const type = original.type === 'IN' ? 'OUT' : 'IN';
    const [saved] = await FundEntry.create([{
      fund: original.fund, type, amount: original.amount, date: today, note: reason, createdBy: admin._id, reversesId: original._id,
    }], { session });
    await audit(admin, 'FUND_ENTRY_REVERSED', { targetId: saved.id, reason, details: { fund: original.fund, reverses: original.id, amount: original.amount } }, session);
    return saved;
  });
}

const FORMULA = /^[=+\-@\t\r]/;
/** Quotes a CSV cell, and defuses text a spreadsheet would run as a formula. */
const cell = (value) => {
  const text = String(value ?? '');
  return `"${(FORMULA.test(text) ? `'${text}` : text).replaceAll('"', '""')}"`;
};

/** For the Admin only, so the real name of an anonymous giver is here, with a column that says so. */
export function ledgerCsv(rows) {
  const head = ['date', 'type', 'amount', 'balance_after', 'note', 'reverses', 'recorded_at', 'donor_name', 'is_anonymous'];
  const lines = rows.map((e) => [e.date, e.type, e.amount, e.balanceAfter, e.note, e.reversesId ?? '', e.createdAt.toISOString(), e.donorName, e.isAnonymous ? 'yes' : 'no'].map(cell).join(','));
  return `﻿${[head.map(cell).join(','), ...lines].join('\r\n')}\r\n`;
}
