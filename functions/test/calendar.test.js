const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../calendarCore');

const dates = (item, from, to) => core.occurrencesBetween(item, from, to).map(o => o.date);
const utc = (s) => Date.parse(s);

test('one-off and multi-day items', () => {
  assert.deepEqual(dates({ startDate: '2026-03-05' }, '2026-03-01', '2026-03-31'), ['2026-03-05']);
  const trip = { startDate: '2026-02-27', endDate: '2026-03-02' };
  assert.deepEqual(core.occurrencesBetween(trip, '2026-03-01', '2026-03-31'),
    [{ date: '2026-02-27', endDate: '2026-03-02' }]);
  assert.deepEqual(dates(trip, '2026-03-03', '2026-03-31'), []);
});

test('weekly on several days, every other week', () => {
  const item = { startDate: '2026-01-07', recurrence: { freq: 'weekly', interval: 2, byDay: [1, 3] } };
  assert.deepEqual(dates(item, '2026-01-01', '2026-02-04'),
    ['2026-01-07', '2026-01-19', '2026-01-21', '2026-02-02', '2026-02-04']);
});

test('monthly on the 31st uses the last day of short months', () => {
  const item = { startDate: '2026-01-31', recurrence: { freq: 'monthly' } };
  assert.deepEqual(dates(item, '2026-01-01', '2026-04-30'),
    ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30']);
});

test('monthly by weekday, including last', () => {
  const second = { startDate: '2026-01-13', recurrence: { freq: 'monthly', monthlyMode: 'weekday' } };
  assert.deepEqual(dates(second, '2026-01-01', '2026-03-31'), ['2026-01-13', '2026-02-10', '2026-03-10']);
  const last = { startDate: '2026-01-30', recurrence: { freq: 'monthly', monthlyMode: 'weekday' } };
  assert.deepEqual(dates(last, '2026-01-01', '2026-03-31'), ['2026-01-30', '2026-02-27', '2026-03-27']);
});

test('yearly across year end and leap day', () => {
  const item = { startDate: '2024-02-29', recurrence: { freq: 'yearly' } };
  assert.deepEqual(dates(item, '2025-01-01', '2028-12-31'),
    ['2025-02-28', '2026-02-28', '2027-02-28', '2028-02-29']);
  const monthly = { startDate: '2026-11-15', recurrence: { freq: 'monthly', interval: 2 } };
  assert.deepEqual(dates(monthly, '2026-11-01', '2027-03-31'), ['2026-11-15', '2027-01-15', '2027-03-15']);
});

test('until, count and exceptions', () => {
  const r = (extra) => ({ startDate: '2026-01-01', recurrence: { freq: 'daily', ...extra } });
  assert.equal(dates(r({ until: '2026-01-04' }), '2026-01-01', '2026-12-31').length, 4);
  assert.deepEqual(dates({ ...r({ count: 3 }), exceptions: { '2026-01-02': true } }, '2026-01-01', '2026-12-31'),
    ['2026-01-01', '2026-01-03']);
});

test('alerts keep wall-clock time across DST', () => {
  const items = { a: { startDate: '2026-03-01', startTime: '08:00', timeZone: 'America/Chicago',
    recurrence: { freq: 'daily' }, alerts: [10] } };
  const at = (iso) => core.dueAlerts(items, utc(iso), 60000).map(d => d.date);
  assert.deepEqual(at('2026-03-07T13:50:00Z'), ['2026-03-07']);   // CST
  assert.deepEqual(at('2026-03-08T12:50:00Z'), ['2026-03-08']);   // CDT, day of the change
  assert.deepEqual(at('2026-03-08T13:50:00Z'), []);
});

test('all-day alerts count back from 9 AM; done occurrences stay quiet', () => {
  const item = { startDate: '2026-07-10', allDay: true, timeZone: 'America/Chicago', alerts: [0, 1440] };
  const at = (iso, it = item) => core.dueAlerts({ a: it }, utc(iso), 60000).length;
  assert.equal(at('2026-07-10T14:00:00Z'), 1);
  assert.equal(at('2026-07-09T14:00:00Z'), 1);
  assert.equal(at('2026-07-10T14:00:00Z', { ...item, done: { '2026-07-10': true } }), 0);
});

test('malformed items are skipped without affecting others', () => {
  const good = { startDate: '2026-07-10', startTime: '09:00', timeZone: 'America/Chicago', alerts: [0] };
  const items = { a: { ...good, timeZone: 'Nope/Nowhere' }, b: { ...good, startDate: '2026-13-45' }, c: null,
    d: { ...good, recurrence: { freq: 'weekly', byDay: ['x'] } }, e: good };
  assert.deepEqual(core.dueAlerts(items, utc('2026-07-10T14:00:00Z'), 60000).map(d => d.id), ['d', 'e']);
});
