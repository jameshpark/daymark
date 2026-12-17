import type { ChangeView, Diff, MessageView, ScheduleView } from '../domain/api';
import {
  addDays,
  daysFrom,
  formatDates,
  formatRange,
  formatWeek,
  runsOf,
  weekdayOf,
  weekStartOf,
} from '../domain/dates';
import type { IsoDate } from '../domain/model';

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
    ...[...diff.added, ...diff.removed, ...diff.overrides].map((a) => a.date),
    ...[...diff.absencesAdded, ...diff.absencesRemoved].flatMap(({ start, end }) => daysFrom(start, end)),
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

/** Where a gap a reply named stands now, once that reply is in the past. */
export type GapNow = 'open' | 'filled' | 'closed' | 'unknown';

/**
 * A gap named by the reply at `since`, as it stands now: filled only when a
 * later change booked someone on that post who's still on it, and otherwise
 * just no longer open (a rule changed, or a later Undo).
 */
export function gapState(
  schedule: ScheduleView,
  messages: readonly MessageView[],
  g: Pick<Diff['added'][number], 'date' | 'shift' | 'role' | 'skill'>,
  since: number,
): GapNow {
  if (weekStartOf(g.date) !== schedule.week) return 'unknown';
  const cell = schedule.cells.find((c) => c.date === g.date && c.shift === g.shift && c.role === g.role);
  if (cell && cell.openSkilled + cell.openGeneral > 0) return 'open';
  const booked = messages
    .slice(since + 1)
    .flatMap((m) => m.change?.diff.added ?? [])
    .filter(
      (a) =>
        a.date === g.date && a.shift === g.shift && a.role === g.role && (!g.skill || a.skill === g.skill),
    );
  return cell?.assigned.some((a) => booked.some((b) => b.staffId === a.staffId)) ? 'filled' : 'closed';
}

/** The first day in the week a change, or a preview, touches, so the phone's day picker can open on it. */
export function firstChanged(change: { diff: Diff } | null, days: readonly IsoDate[]): IsoDate | undefined {
  if (!change) return undefined;
  const { added, removed, absencesAdded, absencesRemoved, rules, overrides } = change.diff;
  return days.find(
    (d) =>
      [...added, ...removed, ...overrides].some((a) => a.date === d) ||
      [...absencesAdded, ...absencesRemoved].some((a) => a.start <= d && d <= a.end) ||
      rules.some((r) => r.weekday === weekdayOf(d)),
  );
}

/**
 * The yes and the no an ask's card answers with: its reply's own "agreed" and
 * "said no" choices. The server takes a pressed choice as exactly its call only
 * from the newest reply, so they show while the ask is newest and still current.
 */
export function askAnswers(message: MessageView, newest: boolean, stale: boolean) {
  if (!message.details.outreach || !newest || stale) return null;
  const answer = (operation: string) => message.details.choices?.find((c) => c.call?.operation === operation);
  const yes = answer('agreed');
  const no = answer('declined');
  return yes && no ? { yes, no } : null;
}
