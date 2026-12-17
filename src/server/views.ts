import type { CellView, InspectView, ScheduleView } from '../domain/api';
import { addDays, formatDay, formatShift, weekDates, weekStartOf } from '../domain/dates';
import {
  ROLE_LABEL,
  SHIFT_HOURS,
  settled,
  type Assignment,
  type IsoDate,
  type Post,
  type World,
} from '../domain/model';
import { describeBlocker } from '../scheduler/constraints';
import { noDirectCover, waysToClose, whoCanTake } from '../scheduler/cover';
import { coverageOn, removedOn, type Coverage } from '../scheduler/coverage';
import { describeCandidate } from '../scheduler/rank';
import type { Store } from './db';
import { firstSettled } from './diff';
import { headChange, loadWorld, undoTarget } from './repo';
import { COMMUNITY } from './seed';

/** The week on screen, clamped to the weeks with shifts, leave or a dated requirement in them, plus the next one to plan. */
export function scheduleView(
  store: Store,
  requested: IsoDate | null,
  today: IsoDate,
  hour = 0,
): ScheduleView {
  const world = loadWorld(store);
  const from = weekStartOf(today);
  const dates = [
    ...world.assignments.map((a) => a.date),
    ...world.absences.flatMap((a) => [a.start, a.end]),
    ...world.overrides.map((o) => o.date),
    ...world.rules.map((r) => r.from).filter((d) => d >= from),
  ].sort();
  const first = weekStartOf(dates[0] ?? from);
  const last = [addDays(from, 7), weekStartOf(dates.at(-1) ?? from)].sort().at(-1) ?? from;
  const wanted = weekStartOf(requested ?? from);
  const week = wanted < first ? first : wanted > last ? last : wanted;
  const days = weekDates(week);
  const closed = week < from;
  const target = undoTarget(store);
  // An edit that reached a shift now ended can't be undone; undo refuses it too.
  const undo = target && !firstSettled({ today, hour }, target.diff) ? target : null;

  const cells: CellView[] = days.flatMap((date) => {
    return coverageOn(world, date).map((c) => {
      // A shift already worked shows what was worked: nothing on it is open to fill.
      const past = settled({ today, hour }, date, c.shift);
      return {
        date,
        shift: c.shift,
        role: c.role,
        skill: c.rule.skill,
        required: c.rule.total,
        assigned: c.assigned,
        skilled: c.skilled,
        openSkilled: past ? 0 : c.openSkilled,
        openGeneral: past ? 0 : c.openGeneral,
        over: c.over,
        settled: past,
        missed: past ? c.openSkilled + c.openGeneral : 0,
        noBackup: past ? [] : withoutBackup(world, c, today),
      };
    });
  });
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
    removed: closed ? 0 : days.filter((d) => d >= today).reduce((n, d) => n + removedOn(world, d, week), 0),
    absences: world.absences.filter((a) => a.end >= week && a.start <= addDays(week, 6)),
    head: headChange(store),
    undo: undo && { id: undo.id, summary: undo.summary },
  };
}

/**
 * The people on a shift still to come whose post nobody else could take without
 * asking: if they call out, someone has to agree to something. It is the same
 * question the inspector and "who can cover" answer, about the same post.
 */
function withoutBackup(world: World, c: Coverage, today: IsoDate): number[] {
  if (c.date < today) return [];
  return c.assigned.filter((a) => noDirectCover(whoCanTake(world, a))).map((a) => a.id);
}

/** Who else could take a post right now, best first, why everyone else in the role can't, and the ways to close it when nobody can. */
export function inspectView(world: World, of: Assignment | Post): InspectView {
  const t = whoCanTake(world, of);
  const { eligible, blocked } = t.ranking;
  return {
    post: t.post,
    holder: t.holder?.id ?? null,
    needed: t.needed,
    options: eligible.map((c) => ({
      name: c.staff.name,
      note: describeCandidate(c),
      // The date is spelled out, so the draft books this post whichever week is on screen when it's sent.
      message: t.left
        ? `Give ${t.left.name}'s ${formatDay(t.post.date)} to ${c.staff.name}`
        : `Put ${c.staff.name} on ${formatShift(t.post.date, t.post.shift)} as ${ROLE_LABEL[t.post.role]}`,
    })),
    blocked: blocked.map((b) => ({ name: b.staff.name, why: describeBlocker(b.staff, t.post, b.blocker) })),
    ...waysToClose(t),
  };
}
