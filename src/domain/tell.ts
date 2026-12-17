import type { ChangeView, Diff } from './api';
import { addDays, formatDates, formatDay, formatWeek, weekStartOf, weekdayOf } from './dates';
import { ROLE_LABEL, firstName, type Assignment, type IsoDate, type Shift, type Staff } from './model';
import { plural, shortName } from './text';

/**
 * Who a change has to reach, worked out from what it wrote: one line per person
 * whose shifts moved, and a short message addressed to each. A line says only
 * what changed for that person; why someone else is out, or who covers whom,
 * stays out of it. Nothing is sent from here.
 */

export interface Notice {
  staffId: string;
  /** "Owen B.: Sun Dec 20 now day 7a-3p, was night" */
  line: string;
  /** "Hi Owen, a change to your schedule: Sun Dec 20 now day 7a-3p, was night." */
  message: string;
}

export interface Telling {
  notices: Notice[];
  /** For a big change that only adds or only removes: "12 people have new shifts next week", shown instead of the lines. */
  summary: string | null;
}

const HOURS: Record<Shift, string> = { day: '7a-3p', evening: '3p-11p', night: '11p-7a' };
/** More new people than this, with nobody moved or taken off, reads as one line. */
const SPELLED_OUT = 6;

const at = (a: Assignment) => `${a.shift} ${HOURS[a.shift]}`;

/** What changed for one person on one date, or null when only a post's tag did. */
function change(diff: Diff, date: IsoDate, was: Assignment | undefined, now: Assignment | undefined) {
  const day = formatDay(date);
  if (was && now) {
    if (was.shift === now.shift && was.role === now.role) return null;
    const role = (a: Assignment) => (was.role === now.role ? '' : ` ${ROLE_LABEL[a.role]}`);
    return `${day} now ${at(now)}${role(now)}, was ${was.shift}${role(was)}`;
  }
  if (now) return `new shift ${day} ${at(now)}`;
  if (!was) return null;
  const covered = diff.added.some(
    (a) => a.date === was.date && a.shift === was.shift && a.role === was.role && a.staffId !== was.staffId,
  );
  return `off ${day}${covered ? ', covered' : ''}`;
}

/** "next week", "this week", "the week of Dec 28 – Jan 3", or the dates. */
function weekOf(dates: readonly IsoDate[], today: IsoDate): string {
  const weeks = [...new Set(dates.map(weekStartOf))];
  const [week] = weeks;
  if (weeks.length !== 1 || !week) return formatDates([...dates].sort());
  const current = weekStartOf(today);
  if (week === current) return 'this week';
  if (week === addDays(current, 7)) return 'next week';
  return `the week of ${formatWeek(week)}`;
}

export function whoToTell(
  shown: Diff,
  staff: readonly Pick<Staff, 'id' | 'name'>[],
  today: IsoDate,
): Telling {
  const diff = shown;
  const people = [...new Set([...diff.removed, ...diff.added].map((a) => a.staffId))];
  const notices: Notice[] = [];
  for (const staffId of people) {
    const person = staff.find((s) => s.id === staffId) ?? { id: staffId, name: staffId };
    const mine = (rows: Assignment[]) => rows.filter((a) => a.staffId === staffId);
    const [was, now] = [mine(diff.removed), mine(diff.added)];
    const dates = [...new Set([...was, ...now].map((a) => a.date))].sort();
    const parts = dates.flatMap((date) => {
      const part = change(
        diff,
        date,
        was.find((a) => a.date === date),
        now.find((a) => a.date === date),
      );
      return part ? [part] : [];
    });
    if (!parts.length) continue;
    notices.push({
      staffId,
      line: `${shortName(person)}: ${parts.join('; ')}`,
      message: `Hi ${firstName(person)}, a change to your schedule: ${parts.join('; ')}.`,
    });
  }
  const many = notices.length > SPELLED_OUT;
  return {
    notices,
    summary:
      many && !diff.removed.length
        ? `${plural(notices.length, 'person', 'people')} ${notices.length === 1 ? 'has' : 'have'} new shifts ${weekOf(
            diff.added.map((a) => a.date),
            today,
          )}`
        : many && !diff.added.length
          ? `${plural(notices.length, 'person', 'people')} ${notices.length === 1 ? 'is' : 'are'} off shifts ${weekOf(
              diff.removed.map((a) => a.date),
              today,
            )}`
          : null,
  };
}

/** Everything Copy messages puts on the clipboard: each person's message under their name. */
export function messagesText(
  notices: readonly Notice[],
  staff: readonly Pick<Staff, 'id' | 'name'>[],
): string {
  return notices
    .map((n) => `To ${staff.find((s) => s.id === n.staffId)?.name ?? n.staffId}:\n${n.message}`)
    .join('\n\n');
}

/** Each person and day whose shift a change wrote. */
const touched = (diff: Diff) =>
  new Set([...diff.added, ...diff.removed].map((a) => `${a.staffId} ${a.date}`));

/**
 * Whether a drafted message no longer holds once `later` changes are made: one
 * of them booked or took someone off the post, or changed what the post needs.
 * An ask to someone also goes out of date when they answer it, their shift
 * that day changes, they go on leave that day or their usual days change: they
 * may no longer be able to take it. An outside-cover request goes out of date
 * when anyone's leave that day does.
 */
export function draftOutOfDate(
  draft: { staffId?: string; post: Pick<Assignment, 'date' | 'shift' | 'role'> },
  later: readonly ChangeView[],
): boolean {
  const { staffId } = draft;
  const { date, shift, role } = draft.post;
  const onPost = (p: { date: IsoDate; shift: Shift; role: string }) =>
    p.date === date && p.shift === shift && p.role === role;
  return later.some(
    ({ diff }) =>
      (staffId
        ? touched(diff).has(`${staffId} ${date}`) ||
          diff.offers.some((o) => o.staffId === staffId && onPost(o.post)) ||
          diff.absencesAdded.some((a) => a.staffId === staffId && a.start <= date && date <= a.end) ||
          diff.availability.some((a) => a.staffId === staffId)
        : [...diff.absencesAdded, ...diff.absencesRemoved].some((a) => a.start <= date && date <= a.end)) ||
      [...diff.added, ...diff.removed, ...diff.overrides].some(onPost) ||
      diff.rules.some(
        (r) => r.weekday === weekdayOf(date) && r.shift === shift && r.role === role && r.from <= date,
      ),
  );
}

/**
 * The changes, oldest first, whose who-to-tell drafts no longer hold: a later
 * change wrote the same person's shift on the same day, or took the change back.
 * Their lines stay readable; there's nothing left to copy.
 */
export function outOfDate(changes: readonly ChangeView[]): Set<number> {
  const stale = new Set<number>();
  changes.forEach((change, i) => {
    const mine = touched(change.diff);
    const later = changes.slice(i + 1);
    if (later.some((l) => l.reverts === change.id || [...touched(l.diff)].some((k) => mine.has(k))))
      stale.add(change.id);
  });
  return stale;
}
