import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { accountTypeFor, ageOn, PRAYERS } from '../src/domain/rules.js';
import { addDays, cycleEnd, cycleState, diffDays, isDate, todayIn } from '../src/domain/dates.js';
import { denseRank, prayerCounts, rankingMetrics } from '../src/domain/ranking.js';
import { dayStatus, evaluateDays, newMilestones, streakOf } from '../src/domain/streak.js';

const record = (date, prayer, extra = {}) => ({
  date, prayer, kind: 'ON_TIME', verification: 'VERIFIED', location: 'MOSQUE', congregation: true, ...extra,
});
const fullDay = (date, extra) => PRAYERS.map((p) => record(date, p, extra));
const START = '2027-01-01';

describe('age policy', () => {
  for (const [birth, expected] of [
    ['2020-01-02', null], ['2020-01-01', 'CAMPAIGN'], ['2011-01-02', 'CAMPAIGN'],
    ['2011-01-01', 'PERSONAL'], ['2009-01-02', 'PERSONAL'], ['2009-01-01', 'PERSONAL'],
  ]) test(`born ${birth} on ${START} is ${expected}`, () => assert.equal(accountTypeFor(birth, START), expected));
  test('birthday itself counts', () => assert.equal(ageOn('2017-01-01', START), 10));
});

describe('dates', () => {
  test('a cycle has exactly 40 days', () => assert.equal(diffDays(START, cycleEnd(START)) + 1, 40));
  test('leap day', () => assert.equal(addDays('2028-02-28', 1), '2028-02-29'));
  test('invalid dates are refused', () => { assert.ok(!isDate('2027-02-30')); assert.ok(!isDate('x')); assert.ok(isDate(START)); });
  test('Bangladesh is ahead of UTC', () => assert.equal(todayIn('Asia/Dhaka', new Date('2026-12-31T19:00:00Z')), START));
  test('cycle boundaries', () => {
    const c = { startDate: START, endDate: cycleEnd(START) };
    assert.equal(cycleState(c, '2026-12-31'), 'SCHEDULED');
    assert.equal(cycleState(c, START), 'ACTIVE');
    assert.equal(cycleState(c, c.endDate), 'ACTIVE');
    assert.equal(cycleState(c, addDays(c.endDate, 1)), 'ENDED');
    assert.equal(cycleState({ ...c, finalizedAt: new Date() }, START), 'FINALIZED');
  });
});

describe('ranking', () => {
  test('a perfect cycle is 200 / 40 / 80', () => {
    const all = Array.from({ length: 40 }, (_, i) => fullDay(addDays(START, i))).flat();
    assert.deepEqual(rankingMetrics(all), { onTimeMosqueCount: 200, fiveMosqueDays: 40, fajrIshaMosqueCount: 80 });
  });
  for (const [name, extra] of [
    ['home', { location: 'HOME' }], ['alone', { congregation: false }], ['Qaza', { kind: 'QAZA' }], ['voided', { verification: 'VOIDED' }],
  ]) test(`${name} prayers never qualify`, () => assert.equal(rankingMetrics([record(START, 'FAJR', extra)]).onTimeMosqueCount, 0));
  test('a prayer is never counted twice', () =>
    assert.equal(rankingMetrics([record(START, 'FAJR'), record(START, 'FAJR')]).onTimeMosqueCount, 1));
  test('on-time mosque count outranks five-prayer days', () => {
    const ranked = denseRank([
      { id: 'a', onTimeMosqueCount: 100, fiveMosqueDays: 20, fajrIshaMosqueCount: 40 },
      { id: 'b', onTimeMosqueCount: 101, fiveMosqueDays: 5, fajrIshaMosqueCount: 30 },
    ]);
    assert.deepEqual(ranked.map((r) => [r.id, r.rank]), [['b', 1], ['a', 2]]);
  });
  test('five-prayer days, then Fajr + Isha, break ties', () => {
    const m = (id, f, fi) => ({ id, onTimeMosqueCount: 50, fiveMosqueDays: f, fajrIshaMosqueCount: fi });
    assert.deepEqual(denseRank([m('a', 5, 20), m('b', 6, 10), m('c', 5, 25)]).map((r) => r.id), ['b', 'c', 'a']);
  });
  test('dense ranking is 1, 1, 1, 2, 3', () => {
    const m = (n) => ({ onTimeMosqueCount: n, fiveMosqueDays: 0, fajrIshaMosqueCount: 0 });
    assert.deepEqual(denseRank([m(78), m(80), m(75), m(80), m(80)]).map((r) => r.rank), [1, 1, 1, 2, 3]);
  });
  test('input is not mutated', () => {
    const input = [{ onTimeMosqueCount: 1 }, { onTimeMosqueCount: 2 }];
    denseRank(input);
    assert.equal(input[0].onTimeMosqueCount, 1);
    assert.equal('rank' in input[0], false);
  });
  test('4 mosque + 1 home = 5', () => {
    const day = fullDay(START).map((r, i) => (i === 0 ? { ...r, location: 'HOME' } : r));
    assert.deepEqual(prayerCounts(day), { mosque: 4, home: 1, total: 5 });
  });
});

describe('Qaza and streak', () => {
  const partial = (n) => fullDay(START).slice(n);
  const qaza = (prayer, extra = {}) => ({ originalDate: START, prayer, status: 'DUE', ...extra });
  const on = (n) => addDays(START, n);
  const day = (qazas, today, records = partial(qazas.length)) => dayStatus({ records, qazas, today });

  test('completed on the following day preserves', () =>
    assert.equal(day([qaza('FAJR', { status: 'COMPLETED', completedOn: on(1) })], on(3)), 'PRESERVED'));
  test('completed one day too late breaks', () =>
    assert.equal(day([qaza('FAJR', { status: 'COMPLETED', completedOn: on(2) })], on(3)), 'BROKEN'));
  test('still due at the end of the following day is not broken yet', () =>
    assert.equal(day([qaza('FAJR')], on(1)), 'AWAITING'));
  test('not completed by then breaks', () => assert.equal(day([qaza('FAJR')], on(2)), 'BROKEN'));
  test('every Qaza of the day is needed', () =>
    assert.equal(day([qaza('FAJR', { status: 'COMPLETED', completedOn: on(1) }), qaza('DHUHR')], on(2)), 'BROKEN'));
  test('pending verification at the deadline does not break', () =>
    assert.equal(day([qaza('FAJR', { status: 'COMPLETION_PENDING', submittedOn: on(1) })], on(5)), 'AWAITING'));
  test('submitted after the deadline does break', () =>
    assert.equal(day([qaza('FAJR', { status: 'COMPLETION_PENDING', submittedOn: on(2) })], on(5)), 'BROKEN'));
  test('unreported prayers are neither missed nor Qaza', () => assert.equal(day([], on(9), partial(1)), 'AWAITING'));
  test('home prayers wait for OQ-02', () => assert.equal(day([], on(9), fullDay(START, { location: 'HOME' })), 'AWAITING'));

  test('a break restarts the streak', () => {
    const days = ['COMPLETE', 'COMPLETE', 'BROKEN', 'COMPLETE', 'AWAITING'].map((status) => ({ status }));
    assert.deepEqual(streakOf(days), { days: 1, awaitingDays: 1, provisional: true });
  });
  test('today is not judged until it ends', () =>
    assert.equal(evaluateDays({ from: START, to: on(39), today: on(3), records: [], qazas: [] }).length, 3));
});

describe('milestones', () => {
  const run = (pattern) => [...pattern].map((c, i) => ({ date: addDays(START, i), status: c === 'C' ? 'COMPLETE' : 'AWAITING' }));
  const datesOf = (m) => Array.from({ length: 7 }, (_, i) => addDays(m.firstDate, i));
  test('7, 14 and 21', () =>
    assert.deepEqual(newMilestones(run('C'.repeat(21))).map((m) => m.runLength), [7, 14, 21]));
  test('six is not enough', () => assert.equal(newMilestones(run('C'.repeat(6))).length, 0));
  test('an unverified day interrupts', () => assert.equal(newMilestones(run('CCCCAC' + 'C'.repeat(5))).length, 0));
  test('five at most in a cycle', () => assert.equal(newMilestones(run('C'.repeat(40))).length, 5));
  test('late verification never reuses a day', () => {
    const [first] = newMilestones(run('A' + 'C'.repeat(7)));
    assert.equal(newMilestones(run('C'.repeat(8)), new Set(datesOf(first))).length, 0);
  });
});
