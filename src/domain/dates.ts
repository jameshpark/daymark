import { SHIFT_INFO, WEEKDAY_NAMES, type IsoDate, type Shift, type Weekday } from './model';

// Calendar math on YYYY-MM-DD strings, in UTC so no date moves with daylight saving or the server's zone.

const DAY_MS = 86_400_000;
export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const toUtc = (date: IsoDate) => new Date(`${date}T00:00:00Z`);

export function dayNumber(date: IsoDate): number {
  return Math.round(toUtc(date).getTime() / DAY_MS);
}

export function addDays(date: IsoDate, days: number): IsoDate {
  return new Date(toUtc(date).getTime() + days * DAY_MS).toISOString().slice(0, 10);
}

export function weekdayOf(date: IsoDate): Weekday {
  return ((toUtc(date).getUTCDay() + 6) % 7) + 1;
}

export function weekStartOf(date: IsoDate): IsoDate {
  return addDays(date, 1 - weekdayOf(date));
}

export function weekDates(weekStart: IsoDate): IsoDate[] {
  return Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
}

/** Every date from `start` to `end`, both included. */
export function daysFrom(start: IsoDate, end: IsoDate): IsoDate[] {
  return Array.from({ length: Math.max(0, dayNumber(end) - dayNumber(start) + 1) }, (_, i) =>
    addDays(start, i),
  );
}

export function dayName(date: IsoDate): string {
  return WEEKDAY_NAMES[weekdayOf(date) - 1] ?? '';
}

/** The local calendar date of `now`, which is what a manager means by "today". */
export function localIsoDate(now: Date): IsoDate {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** "Sat Dec 19" */
export function formatDay(date: IsoDate): string {
  const d = toUtc(date);
  return `${dayName(date).slice(0, 3)} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/** "Sat Dec 19 night" */
export function formatShift(date: IsoDate, shift: Shift): string {
  return `${formatDay(date)} ${SHIFT_INFO[shift].label.toLowerCase()}`;
}

/** "Dec 14 – 20" or "Dec 28 – Jan 3" */
export function formatWeek(weekStart: IsoDate): string {
  const start = toUtc(weekStart);
  const end = toUtc(addDays(weekStart, 6));
  const from = `${MONTHS[start.getUTCMonth()]} ${start.getUTCDate()}`;
  const sameMonth = start.getUTCMonth() === end.getUTCMonth();
  return `${from} – ${sameMonth ? '' : `${MONTHS[end.getUTCMonth()]} `}${end.getUTCDate()}`;
}

/** "Dec 14 – 20" for a whole week, else "Sat Dec 19" or "Thu Dec 17 – Sun Dec 20". */
export function formatRange(first: IsoDate, last: IsoDate): string {
  if (first === last) return formatDay(first);
  if (dayNumber(last) - dayNumber(first) === 6 && weekdayOf(first) === 1) return formatWeek(first);
  return `${formatDay(first)} – ${formatDay(last)}`;
}

/** Runs of consecutive dates, in order. */
export function runsOf(dates: readonly IsoDate[]): IsoDate[][] {
  const runs: IsoDate[][] = [];
  for (const date of [...new Set(dates)].sort()) {
    const run = runs.at(-1);
    const last = run?.at(-1);
    if (run && last && dayNumber(date) - dayNumber(last) === 1) run.push(date);
    else runs.push([date]);
  }
  return runs;
}

/**
 * Exactly the dates given, as a manager would say them: each run of consecutive
 * days as a range, "Mon Dec 28 and Wed Dec 30" when they skip.
 */
export function formatDates(dates: readonly IsoDate[]): string {
  const parts = runsOf(dates).map((run) => formatRange(run[0] ?? '', run.at(-1) ?? ''));
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : (parts[0] ?? '');
}

/** "every day", "weekdays", "weekends", "Mon – Thu, Sat" or "Tue, Thu". Runs of three or more collapse. */
export function formatWeekdays(weekdays: readonly Weekday[]): string {
  const days = [...new Set(weekdays)].sort();
  const key = days.join('');
  if (key === '1234567') return 'every day';
  if (key === '12345') return 'weekdays';
  if (key === '67') return 'weekends';
  const runs: { first: Weekday; last: Weekday }[] = [];
  for (const day of days) {
    const run = runs.at(-1);
    if (run && run.last === day - 1) run.last = day;
    else runs.push({ first: day, last: day });
  }
  const short = (d: Weekday) => WEEKDAY_NAMES[d - 1]?.slice(0, 3) ?? '';
  return runs
    .flatMap(({ first, last }) =>
      last - first >= 2
        ? [`${short(first)} – ${short(last)}`]
        : Array.from({ length: last - first + 1 }, (_, i) => short(first + i)),
    )
    .join(', ');
}
