import { addDays, dayNumber, formatDates, formatDay } from '../domain/dates';
import {
  ROLE_LABEL,
  WEEKDAY_NAMES,
  type AssignmentDraft,
  type Edit,
  type IsoDate,
  type World,
} from '../domain/model';
import { listOf } from '../domain/text';
import type { Scope } from './chat/scope';
import type { Context, OperationName } from './operations';

/**
 * The last check before any write, whichever interpreter chose the operation:
 * the edit may only touch what the message named. Dates stay inside the dates
 * it names (a week intersected with weekdays), named shifts and roles bound what
 * comes off and goes on, only named people lose a shift or get leave, everyone
 * named is part of the change, and a staffing rule changes only to a number the
 * message gave, for weekdays, shifts and roles it named, from an open week.
 * Returns what's wrong, or null when the edit is inside the message.
 */
export function outsideScope(
  scope: Scope,
  name: OperationName,
  edit: Edit,
  world: World,
  ctx: Context,
): string | null {
  const nameOf = (id: string) => world.staff.find((s) => s.id === id)?.name ?? id;

  if (edit.rules.length) {
    if (!scope.counts.length)
      return "that changes a staffing rule, and your message doesn't give a headcount";
    if (scope.specific) return 'staffing rules repeat every week, and your message names particular dates';
    if (ctx.week < ctx.from) return 'the week on screen is closed, and rules apply from this week on';
    for (const r of edit.rules) {
      const what = `${WEEKDAY_NAMES[r.weekday - 1]} ${r.shift} ${ROLE_LABEL[r.role]}`;
      if (!scope.weekdays?.includes(r.weekday)) return `that changes ${what}, and you didn't name that day`;
      if (!scope.shifts?.includes(r.shift)) return `that changes ${what}, and you didn't name that shift`;
      if (!scope.roles?.includes(r.role)) return `that changes ${what}, and you didn't name that role`;
      if (!scope.counts.includes(r.after.total))
        return `that sets ${what} to ${r.after.total}, which you didn't say`;
      const skill = r.after.skill ?? r.before.skill;
      const certified = r.after.skill !== r.before.skill || r.after.skilled !== r.before.skilled;
      if (
        certified &&
        !(skill && scope.skills.includes(skill) && scope.certified.includes(r.after.skilled))
      ) {
        return `that changes how many ${what} posts need a certification, which you didn't say`;
      }
    }
  } else if ((scope.counts.length || scope.certified.length) && name !== 'set_coverage') {
    return "your message has a number in it, and that isn't a staffing rule change";
  }

  const allowed = new Set(scope.dates);
  const touched = [
    ...edit.add.map((a) => a.date),
    ...edit.remove.map((a) => a.date),
    ...edit.absences.flatMap((a) =>
      Array.from({ length: dayNumber(a.end) - dayNumber(a.start) + 1 }, (_, i) => addDays(a.start, i)),
    ),
  ];
  const outside = [...new Set(touched.filter((d) => !allowed.has(d)))].sort();
  if (outside.length) return `that changes ${days(outside)}, and your message covers ${days(scope.dates)}`;

  const named = new Set(scope.people.flatMap((p) => p.ids));
  const losing = [...edit.remove.map((a) => a.staffId), ...edit.absences.map((a) => a.staffId)];
  const unnamed = losing.find((id) => !named.has(id));
  if (unnamed) return `that changes ${nameOf(unnamed)}'s shifts, and you didn't name them`;
  const inEdit = new Set([...losing, ...edit.add.map((a) => a.staffId)]);
  const left = scope.people.find((p) => !p.ids.some((id) => inEdit.has(id)));
  if (left) return `you named ${left.text}, and the change doesn't include them`;

  // A move takes someone off their own shift that day; a backfill takes a post the edit just freed.
  const moved = (a: AssignmentDraft) => edit.add.some((b) => b.staffId === a.staffId && b.date === a.date);
  const backfill = (a: AssignmentDraft) =>
    edit.remove.some(
      (b) => b.staffId !== a.staffId && b.date === a.date && b.shift === a.shift && b.role === a.role,
    );
  const bounded = [...edit.remove.filter((a) => !moved(a)), ...edit.add.filter((a) => !backfill(a))];
  const offShift = bounded.find((a) => scope.shifts && !scope.shifts.includes(a.shift));
  if (offShift) {
    return `that changes a ${offShift.shift} shift on ${formatDay(offShift.date)}, and you named ${listOf(scope.shifts ?? [])}`;
  }
  const offRole = bounded.find((a) => scope.roles && !scope.roles.includes(a.role));
  if (offRole) {
    return `that changes a ${ROLE_LABEL[offRole.role]} post, and you named ${listOf((scope.roles ?? []).map((r) => ROLE_LABEL[r]))}`;
  }
  return null;
}

function days(dates: readonly IsoDate[]): string {
  const contiguous = dates.every((d, i) => i === 0 || dayNumber(d) - dayNumber(dates[i - 1] ?? d) === 1);
  return contiguous || dates.length > 4 ? formatDates(dates) : listOf(dates.map(formatDay));
}
