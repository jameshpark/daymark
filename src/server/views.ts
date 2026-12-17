import type { CellView, InspectView, ScheduleView } from '../domain/api';
import { addDays, weekDates, weekStartOf } from '../domain/dates';
import { SHIFT_HOURS, samePost, type IsoDate, type Post, type World } from '../domain/model';
import { Bookings, describeBlocker } from '../scheduler/constraints';
import { coverageOn, openPosts } from '../scheduler/coverage';
import { describeCandidate, rank } from '../scheduler/rank';
import { describeRepair, findRepair, noRepair, repairCommand } from '../scheduler/repair';
import type { Store } from './db';
import { earliestDate } from './diff';
import { headChange, loadWorld, undoTarget } from './repo';
import { COMMUNITY } from './seed';

/** The week on screen, clamped to the weeks with shifts or leave in them, plus the next one to plan. */
export function scheduleView(store: Store, requested: IsoDate | null, today: IsoDate): ScheduleView {
  const world = loadWorld(store);
  const from = weekStartOf(today);
  const dates = [
    ...world.assignments.map((a) => a.date),
    ...world.absences.flatMap((a) => [a.start, a.end]),
  ].sort();
  const first = weekStartOf(dates[0] ?? from);
  const last = [addDays(from, 7), weekStartOf(dates.at(-1) ?? from)].sort().at(-1) ?? from;
  const wanted = weekStartOf(requested ?? from);
  const week = wanted < first ? first : wanted > last ? last : wanted;
  const days = weekDates(week);
  const closed = week < from;
  const target = undoTarget(store);
  // An edit in a week that has since closed can't be undone; undo refuses it too.
  const undo = target && (earliestDate(target.diff) ?? from) >= from ? target : null;

  const cells: CellView[] = days.flatMap((date) =>
    coverageOn(world, date).map((c) => ({
      date,
      shift: c.shift,
      role: c.role,
      skill: c.rule.skill,
      assigned: c.assigned,
      skilled: c.skilled,
      // A closed week shows what was worked; a rule changed since doesn't reopen it.
      openSkilled: closed ? 0 : c.openSkilled,
      openGeneral: closed ? 0 : c.openGeneral,
      over: closed ? 0 : c.over,
    })),
  );
  const inWeek = world.assignments.filter((a) => a.date >= week && a.date <= addDays(week, 6));

  return {
    week,
    today,
    closed,
    prevWeek: week > first ? addDays(week, -7) : null,
    nextWeek: week < last ? addDays(week, 7) : null,
    community: COMMUNITY,
    staff: world.staff.map((s) => ({
      ...s,
      hours: inWeek.filter((a) => a.staffId === s.id).length * SHIFT_HOURS,
    })),
    cells,
    absences: world.absences.filter((a) => a.end >= week && a.start <= addDays(week, 6)),
    head: headChange(store),
    undo: undo && { id: undo.id, summary: undo.summary },
  };
}

/** Who else could take a post right now, best first, and the rule that stops everyone else in the role. */
export function inspectView(world: World, post: Post): InspectView {
  const holders = new Set(
    world.assignments
      .filter((a) => a.date === post.date && a.shift === post.shift && a.role === post.role)
      .map((a) => a.staffId),
  );
  const others = world.staff.filter((s) => !holders.has(s.id));
  const { eligible, blocked } = rank(new Bookings(world), others, post);
  const open = openPosts(world, [post.date]).some((p) => samePost(p, post));
  return {
    post,
    options: eligible.map((c) => ({ name: c.staff.name, note: describeCandidate(c) })),
    blocked: blocked.map((b) => ({ name: b.staff.name, why: describeBlocker(b.staff, post, b.blocker) })),
    fix: open && eligible.length === 0 ? fixFor(world, post) : null,
  };
}

function fixFor(world: World, post: Post): InspectView['fix'] {
  const repair = findRepair(world, post);
  return repair
    ? { text: `One fix: ${describeRepair(repair)}.`, message: repairCommand(repair) }
    : { text: noRepair(world, post), message: null };
}
