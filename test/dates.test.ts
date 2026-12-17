import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addDays,
  formatDates,
  formatDay,
  formatWeek,
  formatWeekdays,
  weekdayOf,
  weekStartOf,
  weekDates,
} from '../src/domain/dates';

test('weeks run Monday to Sunday', () => {
  assert.equal(weekdayOf('2026-12-14'), 1);
  assert.equal(weekdayOf('2026-12-20'), 7);
  assert.equal(weekStartOf('2026-12-20'), '2026-12-14');
  assert.equal(weekStartOf('2026-12-14'), '2026-12-14');
  assert.deepEqual(weekDates('2026-12-28').slice(-2), ['2027-01-02', '2027-01-03']);
});

test('date math crosses months and years', () => {
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2027-03-01', -1), '2027-02-28');
});

test('formats days and weeks the way a schedule reads', () => {
  assert.equal(formatDay('2026-12-19'), 'Sat Dec 19');
  assert.equal(formatWeek('2026-12-14'), 'Dec 14 – 20');
  assert.equal(formatWeek('2026-12-28'), 'Dec 28 – Jan 3');
});

test('weekdays read the way a manager says them', () => {
  assert.equal(formatWeekdays([1, 2, 3, 4, 5, 6, 7]), 'every day');
  assert.equal(formatWeekdays([6, 7]), 'weekends');
  assert.equal(formatWeekdays([2, 4]), 'Tue, Thu');
  assert.equal(formatWeekdays([1, 2, 3, 4, 6]), 'Mon – Thu, Sat');
  assert.equal(formatWeekdays([1, 2, 3, 4, 5, 6]), 'Mon – Sat');
});

test('a set of dates reads as exactly those dates', () => {
  assert.equal(formatDates(['2026-12-28', '2026-12-30']), 'Mon Dec 28 and Wed Dec 30');
  assert.equal(formatDates(['2026-12-19', '2026-12-20']), 'Sat Dec 19 – Sun Dec 20');
  assert.equal(formatDates(weekDates('2026-12-14')), 'Dec 14 – 20');
  assert.equal(
    formatDates(['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-18']),
    'Mon Dec 14 – Wed Dec 16 and Fri Dec 18',
  );
});
