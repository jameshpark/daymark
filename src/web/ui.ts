import type { ChangeView, Diff } from '../domain/api';
import { addDays, formatDates, formatRange, formatWeek, runsOf, weekStartOf } from '../domain/dates';
import type { IsoDate, Role } from '../domain/model';

export const ROLE_COLOR: Record<Role, string> = { RN: 'green', LPN: 'blue', CNA: 'purple', MED_TECH: 'gold' };

/**
 * The week to show once a change lands: the week it touched when none of it is
 * on screen. Undo leaves the screen alone, so the next "Saturday" still means the
 * week the manager was looking at.
 */
export function weekToShow(change: ChangeView, shown: IsoDate): IsoDate {
  if (change.kind === 'undo') return shown;
  const { added, removed, absencesAdded, absencesRemoved, overrides, rules } = change.diff;
  const dates = [...added, ...removed, ...overrides].map((a) => a.date);
  const starts = [...absencesAdded, ...absencesRemoved].map((a) => a.start);
  const touched = [...dates, ...starts, ...rules.map((r) => r.from)].sort();
  if (touched.length === 0 || touched.some((d) => d >= shown && d <= addDays(shown, 6))) return shown;
  return weekStartOf(touched[0] ?? shown);
}

/** The days a change touches, and the other weeks among them, which the calendar isn't showing. */
export function datesLine(diff: Diff, week: IsoDate): string | null {
  const days = [
    ...diff.added.map((a) => a.date),
    ...diff.removed.map((a) => a.date),
    ...diff.overrides.map((o) => o.date),
    ...[...diff.absencesAdded, ...diff.absencesRemoved].flatMap(({ start, end }) => {
      const span: string[] = [];
      for (let d = start; d <= end; d = addDays(d, 1)) span.push(d);
      return span;
    }),
  ];
  const dated = [...new Set(days)].sort();
  const [first, last] = [dated[0], dated.at(-1)];
  if (!first || !last) return null;
  const others = [...new Set(dated.map(weekStartOf))].filter((w) => w !== week);
  const when = runsOf(dated).length > 3 ? formatRange(first, last) : formatDates(dated);
  if (!others.length) return `Dates: ${when}`;
  if (!dated.some((d) => weekStartOf(d) === week)) return `Dates: ${when}, not on screen`;
  return `Dates: ${when}, including the week of ${others.map(formatWeek).join(' and ')}, not on screen`;
}
