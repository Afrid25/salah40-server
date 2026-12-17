import { FundEntry } from '../models/index.js';
import { FUNDS, RECENT_ENTRIES } from '../domain/funds.js';
import { conflict, notFound, unprocessable } from '../errors.js';
import { audit, inTx } from './audit.js';

const signed = { $cond: [{ $eq: ['$type', 'IN'] }, '$amount', { $multiply: ['$amount', -1] }] };

/** Each fund's balance (in minus out) and when it last changed, in one aggregation. */
async function totals() {
  const rows = await FundEntry.aggregate([{ $group: { _id: '$fund', balance: { $sum: signed }, updatedAt: { $max: '$createdAt' } } }]);
  return new Map(rows.map((r) => [r._id, r]));
}

/** What a mentor sees: both balances, when each last changed, and its last few entries. Read only. */
export async function summary() {
  const [sums, recent] = await Promise.all([
    totals(),
    Promise.all(FUNDS.map((fund) => FundEntry.find({ fund }).sort({ createdAt: -1 }).limit(RECENT_ENTRIES)
      .select('type amount date note reversesId createdAt').lean())),
  ]);
  return FUNDS.map((fund, i) => ({ fund, balance: sums.get(fund)?.balance ?? 0, updatedAt: sums.get(fund)?.updatedAt ?? null, recent: recent[i] }));
}

/**
 * A fund's entries with the balance after each, oldest first so the balance can run, optionally only
 * those dated within [from, to]. The balance always counts everything before, not just what is shown.
 */
export async function ledger(fund, { from, to } = {}) {
  const all = await FundEntry.find({ fund }).sort({ date: 1, createdAt: 1 }).select('-__v').lean();
  let balance = 0;
  const rows = all.map((e) => {
    balance += e.type === 'IN' ? e.amount : -e.amount;
    return { ...e, balanceAfter: balance };
  });
  const reversed = new Set(rows.filter((e) => e.reversesId).map((e) => String(e.reversesId)));
  return rows
    .filter((e) => (!from || e.date >= from) && (!to || e.date <= to))
    .map((e) => ({ ...e, isReversed: reversed.has(String(e._id)) }))
    .reverse();
}

/** The balance a fund would have after this entry, to warn when it would go below zero. */
const after = async (fund, type, amount) => ((await totals()).get(fund)?.balance ?? 0) + (type === 'IN' ? amount : -amount);

export async function addEntry(admin, { fund, type, amount, date, note }) {
  const balanceAfter = await after(fund, type, amount);
  const entry = await inTx(async (session) => {
    const [saved] = await FundEntry.create([{ fund, type, amount, date, note, createdBy: admin._id }], { session });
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

export function ledgerCsv(rows) {
  const head = ['date', 'type', 'amount', 'balance_after', 'note', 'reverses', 'recorded_at'];
  const lines = rows.map((e) => [e.date, e.type, e.amount, e.balanceAfter, e.note, e.reversesId ?? '', e.createdAt.toISOString()].map(cell).join(','));
  return `﻿${[head.map(cell).join(','), ...lines].join('\r\n')}\r\n`;
}
