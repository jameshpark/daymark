import { formatDates, formatDay, formatShift, formatWeekdays, weekdayOf } from '../domain/dates';
import { describePost, plural } from '../domain/text';
import {
  ABSENCE_PHRASE,
  ROLE_LABEL,
  firstName,
  postOf,
  samePost,
  type AbsenceKind,
  type Assignment,
  type Edit,
  type IsoDate,
  type Post,
  type Role,
  type RuleChange,
  type Shift,
  type Staff,
  type Weekday,
  type World,
} from '../domain/model';
import { Bookings, describeBlocker, findBlocker } from './constraints';
import { comparePosts, coverageOn, openPosts } from './coverage';
import { fill, type Gap } from './fill';
import { pickReason, rank } from './rank';

/**
 * A change worked out against the current schedule, not yet written. `summary`
 * names it (it's what Undo says), `gaps` are posts it couldn't fill and `notes`
 * are anything else the manager should know.
 */
export type Plan =
  { ok: true; edit: Edit; summary: string; gaps: Gap[]; notes: string[] } | { ok: false; reason: string };

const refuse = (reason: string): Plan => ({ ok: false, reason });
const edit = (parts: Partial<Edit>): Edit => ({ add: [], remove: [], absences: [], rules: [], ...parts });
const done = (parts: Partial<Edit>, summary: string, gaps: Gap[] = [], notes: string[] = []): Plan => ({
  ok: true,
  edit: edit(parts),
  summary,
  gaps,
  notes,
});

function bookingOn(world: World, staff: Staff, date: IsoDate): Assignment | undefined {
  return world.assignments.find((a) => a.staffId === staff.id && a.date === date);
}

const ruleKey = (r: { weekday: Weekday; shift: Shift; role: Role }) => `${r.weekday} ${r.shift} ${r.role}`;

/** The schedule as it will be once `edit` commits. New rows get placeholder ids; planning never reads them. */
export function afterEdit(world: World, edit: Edit): World {
  const removed = new Set(edit.remove.map((a) => a.id));
  const changed = new Set(edit.rules.map(ruleKey));
  return {
    staff: world.staff,
    rules: [
      ...world.rules.filter((r) => !changed.has(ruleKey(r))),
      ...edit.rules.map((c) => ({ weekday: c.weekday, shift: c.shift, role: c.role, ...c.after })),
    ],
    absences: [...world.absences, ...edit.absences.map((a, i) => ({ ...a, id: -1 - i }))],
    assignments: [
      ...world.assignments.filter((a) => !removed.has(a.id)),
      ...edit.add.map((a, i) => ({ ...a, id: -1 - i })),
    ],
  };
}

function without(world: World, removed: readonly Assignment[]): World {
  return { ...world, assignments: world.assignments.filter((a) => !removed.includes(a)) };
}

/** The posts that open when `removed` come off. Someone booked over the rule opens none. */
function opened(world: World, removed: readonly Assignment[]): Post[] {
  const dates = [...new Set(removed.map((a) => a.date))];
  const before = openPosts(world, dates);
  return openPosts(without(world, removed), dates).filter((post) => {
    const i = before.findIndex((p) => samePost(p, post));
    if (i < 0) return true;
    before.splice(i, 1);
    return false;
  });
}

/** Records the absence even when the person has no shift, then backfills only the posts their absence opens. */
export function planCallout(
  world: World,
  staff: Staff,
  start: IsoDate,
  end: IsoDate,
  kind: AbsenceKind,
): Plan {
  const when = start === end ? formatDay(start) : `${formatDay(start)} – ${formatDay(end)}`;
  const covered = world.absences.find((a) => a.staffId === staff.id && a.start <= start && end <= a.end);
  if (covered) return refuse(`${staff.name} is already logged ${ABSENCE_PHRASE[covered.kind]} ${when}.`);

  const absence = { staffId: staff.id, start, end, kind };
  const held = world.assignments.filter((a) => a.staffId === staff.id && start <= a.date && a.date <= end);
  const after = { ...without(world, held), absences: [...world.absences, { ...absence, id: 0 }] };
  const { added, gaps } = fill(after, opened(world, held));
  const notes = held.length
    ? []
    : [`${firstName(staff)} wasn't scheduled ${when}; logged ${firstName(staff)} out anyway.`];
  return done(
    { absences: [absence], remove: held, add: added },
    `${staff.name} ${ABSENCE_PHRASE[kind]} ${when}`,
    gaps,
    notes,
  );
}

/** Trades two people's shifts on one date. Both destinations are checked with both original shifts released. */
export function planSwap(world: World, a: Staff, b: Staff, date: IsoDate): Plan {
  if (a.id === b.id) return refuse('Pick two different people to swap.');
  const aShift = bookingOn(world, a, date);
  const bShift = bookingOn(world, b, date);
  if (!aShift || !bShift) {
    const [working, idle] = aShift ? [a, b] : [b, a];
    if (!aShift && !bShift)
      return refuse(`Neither ${firstName(a)} nor ${firstName(b)} works ${formatDay(date)}.`);
    return refuse(
      `${firstName(idle)} isn't working ${formatDay(date)}, so there's nothing to trade. To hand ${firstName(working)}'s shift over, say "Give ${firstName(working)}'s ${formatDay(date)} to ${firstName(idle)}".`,
    );
  }
  if (aShift.shift === bShift.shift && aShift.role === bShift.role && aShift.skill === bShift.skill) {
    return refuse(`${firstName(a)} and ${firstName(b)} already work the same post that day.`);
  }

  const bookings = new Bookings(without(world, [aShift, bShift]));
  for (const [person, post] of [
    [a, bShift],
    [b, aShift],
  ] as const) {
    const blocker = findBlocker(bookings, person, post);
    if (blocker) return refuse(`Can't swap: ${describeBlocker(person, post, blocker)}.`);
  }
  return done(
    {
      remove: [aShift, bShift],
      add: [
        { ...postOf(bShift), staffId: a.id, reason: `Swapped with ${firstName(b)} by request` },
        { ...postOf(aShift), staffId: b.id, reason: `Swapped with ${firstName(a)} by request` },
      ],
    },
    `Swapped ${firstName(a)} and ${firstName(b)} on ${formatDay(date)}`,
  );
}

/**
 * Hands someone's shift to a named person or the best eligible one. No absence is
 * recorded. With nobody named and the shift over its rule, they just come off.
 */
export function planReplace(world: World, staff: Staff, date: IsoDate, replacement: Staff | null): Plan {
  const current = bookingOn(world, staff, date);
  if (!current) return refuse(`${firstName(staff)} isn't scheduled ${formatDay(date)}.`);
  const [freed] = opened(world, [current]);
  const shift = formatShift(date, current.shift);
  if (!freed && !replacement) {
    return done({ remove: [current] }, `Took ${firstName(staff)} off ${shift}`, [], [overNote(current)]);
  }
  const post = freed ?? postOf(current);
  const bookings = new Bookings(without(world, [current]));

  if (replacement) {
    if (replacement.id === staff.id) return refuse(`${firstName(staff)} already has that shift.`);
    const blocker = findBlocker(bookings, replacement, post);
    if (blocker)
      return refuse(`${describeBlocker(replacement, post, blocker)}, so ${firstName(staff)} stays on.`);
    return done(
      {
        remove: [current],
        add: [{ ...post, staffId: replacement.id, reason: `Took over from ${firstName(staff)} by request` }],
      },
      `${firstName(replacement)} took ${firstName(staff)}'s ${shift}`,
    );
  }
  const eligible = rank(bookings, world.staff, post).eligible.filter((c) => c.staff.id !== staff.id);
  const taker = eligible[0]?.staff;
  if (!taker)
    return refuse(`Nobody else can take ${firstName(staff)}'s ${describePost(post)}, so they stay on.`);
  const reason = pickReason(eligible);
  return done(
    { remove: [current], add: [{ ...post, staffId: taker.id, reason }] },
    `${firstName(taker)} took ${firstName(staff)}'s ${shift}`,
  );
}

const overNote = (left: Assignment) =>
  `${formatShift(left.date, left.shift)} was over its ${ROLE_LABEL[left.role]} rule, so nobody needs to cover it.`;

/**
 * Puts someone on an open post. If they already work that day it is a move, and
 * the post they leave needs a backfill: the named one or the best eligible. Both
 * or neither. Leaving a shift that was over its rule needs no backfill.
 */
export function planAssign(
  world: World,
  staff: Staff,
  target: { date: IsoDate; shift: Shift; role: Role | null },
  backfill: Staff | null,
): Plan {
  const { date, shift } = target;
  const current = bookingOn(world, staff, date);
  if (current?.shift === shift)
    return refuse(`${firstName(staff)} is already on ${formatShift(date, shift)}.`);
  const after = current ? without(world, [current]) : world;
  const bookings = new Bookings(after);

  const fits = openPosts(world, [date])
    .filter((p) => p.shift === shift && (target.role === null || p.role === target.role))
    .sort(comparePosts);
  const [first] = fits;
  if (!first) return refuse(`${formatShift(date, shift)} has no open post. Raise the total first.`);
  const post = fits.find((p) => !findBlocker(bookings, staff, p));
  if (!post) {
    const blocker = findBlocker(bookings, staff, first);
    return refuse(blocker ? `${describeBlocker(staff, first, blocker)}.` : 'That post is taken.');
  }
  const placed = {
    ...post,
    staffId: staff.id,
    reason: current ? 'Moved here by request' : 'Assigned by request',
  };
  if (!current) return done({ add: [placed] }, `${firstName(staff)} on ${describePost(post)}`);

  const [opening] = opened(world, [current]);
  if (!opening && !backfill) {
    return done(
      { remove: [current], add: [placed] },
      `Moved ${firstName(staff)} to ${formatShift(date, shift)}`,
      [],
      [overNote(current)],
    );
  }
  bookings.book(placed);
  const freed = opening ?? postOf(current);
  const eligible = rank(bookings, world.staff, freed).eligible;
  if (backfill) {
    const blocker = findBlocker(bookings, backfill, freed);
    if (blocker)
      return refuse(
        `${describeBlocker(backfill, freed, blocker)}, so I left ${firstName(staff)} where they were.`,
      );
  }
  const taker = backfill ?? eligible[0]?.staff;
  if (!taker) {
    return refuse(`Nobody can cover ${firstName(staff)}'s ${describePost(freed)}, so I left them there.`);
  }
  const reason = backfill ? `Covering for ${firstName(staff)} by request` : pickReason(eligible);
  return done(
    { remove: [current], add: [placed, { ...freed, staffId: taker.id, reason }] },
    `Moved ${firstName(staff)} to ${formatShift(date, shift)}; ${firstName(taker)} covers ${freed.shift}`,
  );
}

/** Fills the open posts on `dates`, optionally just one shift or role. */
export function planFill(
  world: World,
  dates: readonly IsoDate[],
  only: { shift: Shift | null; role: Role | null },
): Plan {
  const posts = openPosts(world, dates).filter(
    (p) => (!only.shift || p.shift === only.shift) && (!only.role || p.role === only.role),
  );
  const what = [only.shift, only.role && ROLE_LABEL[only.role], 'shift'].filter(Boolean).join(' ');
  const when = formatDates(dates);
  if (posts.length === 0) return refuse(`No open ${what}s ${when}.`);
  const { added, gaps } = fill(world, posts);
  return done(
    { add: added },
    `Filled ${added.length} of ${plural(posts.length, `open ${what}`)}, ${when}`,
    gaps,
  );
}

/** A new total for one role on one weekday shift. */
export interface RuleTarget {
  weekday: Weekday;
  shift: Shift;
  role: Role;
  total: number;
}

/** Groups rule lines that differ only by weekday: "Weekends day CNA 2 → 3; every day night RN 1 → 2". */
function describeByDays<T extends { weekday: Weekday }>(
  items: readonly T[],
  line: (item: T) => string,
): string {
  const groups = new Map<string, Weekday[]>();
  for (const item of items) groups.set(line(item), [...(groups.get(line(item)) ?? []), item.weekday]);
  const text = [...groups].map(([what, days]) => `${formatWeekdays(days)} ${what}`).join('; ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Sets totals. A total nobody could ever meet is refused with the math. Lowering
 * one never takes anyone off: the notes say who is over and how to release them.
 * With `fillDates`, the new openings on those dates are filled in the same change.
 */
export function planCoverage(
  world: World,
  targets: readonly RuleTarget[],
  options: { from: IsoDate; fillDates: readonly IsoDate[] | null },
): Plan {
  for (const t of targets) {
    const holders = world.staff.filter((s) => s.roles.includes(t.role)).length;
    if (t.total > holders) {
      const who = holders === 1 ? '1 person works' : `${holders} people work`;
      return refuse(
        `Only ${who} as ${ROLE_LABEL[t.role]}, so ${t.total} can never be met. Pick up to ${holders}.`,
      );
    }
  }

  const rules: RuleChange[] = [];
  const unchanged: RuleTarget[] = [];
  for (const t of new Map(targets.map((t) => [ruleKey(t), t])).values()) {
    const rule = world.rules.find((r) => ruleKey(r) === ruleKey(t)) ?? { total: 0, skill: null, skilled: 0 };
    if (rule.total === t.total) {
      unchanged.push(t);
      continue;
    }
    const skilled = Math.min(rule.skilled, t.total);
    rules.push({
      weekday: t.weekday,
      shift: t.shift,
      role: t.role,
      before: { total: rule.total, skill: rule.skill, skilled: rule.skilled },
      after: { total: t.total, skill: skilled ? rule.skill : null, skilled },
    });
  }
  const already = unchanged.length
    ? `${describeByDays(unchanged, (t) => `${t.shift} ${ROLE_LABEL[t.role]} already ${t.total}`)}.`
    : null;
  if (rules.length === 0) return refuse(`Nothing to change. ${already ?? ''}`);

  const changed = new Set(rules.map(ruleKey));
  const after = afterEdit(world, edit({ rules }));
  const touches = (p: { date: IsoDate; shift: Shift; role: Role }) =>
    changed.has(ruleKey({ weekday: weekdayOf(p.date), shift: p.shift, role: p.role }));

  const booked = [...new Set(world.assignments.map((a) => a.date))].filter((d) => d >= options.from).sort();
  const over = booked.flatMap((date) => coverageOn(after, date).filter((c) => c.over > 0 && touches(c)));
  const notes = over.slice(0, 3).map((c) => {
    // Name someone whose leaving opens nothing, never the one holding the skilled post.
    const spare = c.assigned.findLast((a) => opened(after, [a]).length === 0);
    const who = world.staff.find((s) => s.id === spare?.staffId);
    const release = who ? ` Say "take ${who.name} off ${formatDay(c.date)}" to release them.` : '';
    return `${formatShift(c.date, c.shift)}: ${plural(c.assigned.length, ROLE_LABEL[c.role])} booked, ${c.over} over the rule.${release}`;
  });
  if (over.length > 3)
    notes.push(`${plural(over.length - 3, 'more shift')} over the rule; the grid marks them.`);
  if (already) notes.unshift(already);

  const openings = options.fillDates ? openPosts(after, options.fillDates).filter(touches) : [];
  const { added, gaps } = fill(after, openings);
  const summary = describeByDays(
    rules,
    (c) => `${c.shift} ${ROLE_LABEL[c.role]} ${c.before.total} → ${c.after.total}`,
  );
  const filled = openings.length ? `; filled ${added.length} of ${plural(openings.length, 'opening')}` : '';
  return done({ rules, add: added }, `${summary}${filled}`, gaps, notes);
}
