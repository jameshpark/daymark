import type { Choice } from '../domain/api';
import {
  addDays,
  daysFrom,
  formatDates,
  formatDay,
  formatShift,
  formatWeek,
  weekdayOf,
  weekStartOf,
} from '../domain/dates';
import { describePost, describeUsual, listOf, plural } from '../domain/text';
import {
  ABSENCE_PHRASE,
  ABSENCE_SENTENCE,
  ROLES,
  ROLE_LABEL,
  SHIFTS,
  SKILL_LABEL,
  WEEKDAY_NAMES,
  firstName,
  postOf,
  samePost,
  type AbsenceKind,
  type Assignment,
  type CoverageOverride,
  type CoverageRule,
  type Edit,
  type OverrideChange,
  type IsoDate,
  type Post,
  type Role,
  type RuleChange,
  type RuleCounts,
  type Shift,
  type Skill,
  type Staff,
  type UsualShift,
  type Weekday,
  type World,
} from '../domain/model';
import {
  Bookings,
  describeBlocker,
  findBlocker,
  findHardBlocker,
  stretches,
  type Blocker,
} from './constraints';
import {
  comparePosts,
  countsOf,
  coverageOn,
  firstOn,
  openPosts,
  overrideOn,
  ruleAt,
  ruleFor,
  sameCounts,
  weeklyRule,
  withRule,
  type Coverage,
} from './coverage';
import { describeShortage, shortages } from './capacity';
import { fill, pickable, type Gap } from './fill';
import { describeStretch, pickReason, rank } from './rank';

/**
 * A change worked out against the current schedule, not yet written. `summary`
 * names it once made (it's what Undo says), `does` names it while it's only a
 * preview, `gaps` are posts it couldn't fill and `notes` are anything else the
 * manager should know.
 */
export type Plan =
  | { ok: true; edit: Edit; summary: string; does: string; gaps: Gap[]; notes: string[] }
  | { ok: false; reason: string; choices?: Choice[] };

const refuse = (reason: string, choices?: Choice[]): Plan => ({
  ok: false,
  reason,
  ...(choices && { choices }),
});
/** A whole edit from the parts a change touches. */
export const edit = (parts: Partial<Edit>): Edit => ({
  add: [],
  remove: [],
  absences: [],
  absencesRemoved: [],
  rules: [],
  overrides: [],
  availability: [],
  offers: [],
  ...parts,
});
const done = (
  parts: Partial<Edit>,
  summary: string,
  { gaps = [], notes = [], does = summary }: { gaps?: Gap[]; notes?: string[]; does?: string } = {},
): Plan => ({ ok: true, edit: edit(parts), summary, does, gaps, notes });

function bookingOn(world: World, staff: Staff, date: IsoDate): Assignment | undefined {
  return world.assignments.find((a) => a.staffId === staff.id && a.date === date);
}

const ruleKey = (r: { weekday: Weekday; shift: Shift; role: Role }) => `${r.weekday} ${r.shift} ${r.role}`;

/** The schedule as it will be once `edit` commits. New rows get placeholder ids; planning never reads them. */
export function afterEdit(world: World, edit: Edit): World {
  const removed = new Set(edit.remove.map((a) => a.id));
  const ended = new Set(edit.absencesRemoved.map((a) => a.id));
  const usual = new Map(edit.availability.map((a) => [a.staffId, a.after]));
  return {
    staff: world.staff.map((s) => ({ ...s, availability: usual.get(s.id) ?? s.availability })),
    rules: edit.rules.reduce<readonly CoverageRule[]>(withRule, world.rules),
    overrides: edit.overrides.reduce<readonly CoverageOverride[]>(
      (all, o) => [
        ...all.filter((x) => !(x.date === o.date && x.shift === o.shift && x.role === o.role)),
        ...(o.after ? [{ date: o.date, shift: o.shift, role: o.role, ...o.after }] : []),
      ],
      world.overrides,
    ),
    absences: [
      ...world.absences.filter((a) => !ended.has(a.id)),
      ...edit.absences.map((a, i) => ({ ...a, id: -1 - i })),
    ],
    assignments: [
      ...world.assignments.filter((a) => !removed.has(a.id)),
      ...edit.add.map((a, i) => ({ ...a, id: -1 - i })),
    ],
    offers: [
      ...world.offers.flatMap((o) => {
        const change = edit.offers.find((c) => c.id === o.id);
        if (!change) return [o];
        return change.after ? [{ ...o, status: change.after }] : [];
      }),
      ...edit.offers.flatMap((c, i) =>
        c.id === null && c.after ? [{ id: -1 - i, staffId: c.staffId, post: c.post, status: c.after }] : [],
      ),
    ],
  };
}

function without(world: World, removed: readonly Assignment[]): World {
  const ids = new Set(removed.map((a) => a.id));
  return { ...world, assignments: world.assignments.filter((a) => !ids.has(a.id)) };
}

/** Someone's post when their leaving opens nothing: they were over the rule, so it needs no certification. */
const spare = (a: Assignment): Post => ({ ...postOf(a), skill: null });

/** The posts that open when `removed` come off. Someone booked over the rule opens none. */
export function opened(world: World, removed: readonly Assignment[]): Post[] {
  const dates = [...new Set(removed.map((a) => a.date))];
  const before = openPosts(world, dates);
  return openPosts(without(world, removed), dates).filter((post) => {
    const i = before.findIndex((p) => samePost(p, post));
    if (i < 0) return true;
    before.splice(i, 1);
    return false;
  });
}

const span = (start: IsoDate, end: IsoDate) =>
  start === end ? formatDay(start) : `${formatDay(start)} – ${formatDay(end)}`;

/**
 * Each rule is checked against the roster on its own; a day's shifts together can
 * still ask for more distinct people than hold the role or certification. Those
 * posts stay open, visibly, rather than being refused: it may be the reason to
 * call an agency.
 */
function beyondRoster(
  world: World,
  changed: readonly { date: IsoDate; role: Role; every: boolean }[],
): string[] {
  const seen = new Set<string>();
  return changed.flatMap(({ date, role, every }) => {
    const key = `${every ? weekdayOf(date) : date} ${role}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return shortages(world, date, every)
      .filter((s) => s.role === role)
      .map(describeShortage);
  });
}

/**
 * Records the absence even when the person has no shift, then backfills only the
 * posts their absence opens: with `cover` when one is named, otherwise the best
 * eligible. Leave that overlaps leave already logged is refused with its dates.
 */
export function planCallout(
  world: World,
  staff: Staff,
  start: IsoDate,
  end: IsoDate,
  kind: AbsenceKind,
  cover: Staff | null = null,
  requested = false,
  shift: Shift | null = null,
): Plan {
  const when = `${span(start, end)}${shift ? ` ${shift}` : ''}`;
  const logged = world.absences.find(
    (a) =>
      a.staffId === staff.id &&
      a.start <= end &&
      start <= a.end &&
      (a.shift === null || shift === null || a.shift === shift),
  );
  if (logged) {
    return refuse(
      `${staff.name} is already logged ${ABSENCE_PHRASE[logged.kind]} ${span(logged.start, logged.end)}${logged.shift ? ` ${logged.shift}` : ''}. Undo that or log only the other days.`,
    );
  }

  const absence = { staffId: staff.id, start, end, kind, shift };
  const held = world.assignments.filter(
    (a) => a.staffId === staff.id && start <= a.date && a.date <= end && (!shift || a.shift === shift),
  );
  const after = { ...without(world, held), absences: [...world.absences, { ...absence, id: 0 }] };
  const posts = opened(world, held);
  // Time off someone asked for reads as the manager approving it, not as a call-out.
  const summary = requested
    ? `Approved ${staff.name}'s request: ${ABSENCE_PHRASE[kind]} ${when}`
    : `${staff.name} ${ABSENCE_PHRASE[kind]} ${when}`;
  const does = requested ? `Approves ${staff.name}'s request: ${ABSENCE_PHRASE[kind]} ${when}` : summary;
  if (cover) {
    if (cover.id === staff.id) return refuse(`${firstName(staff)} can't cover their own absence.`);
    if (!posts.length) {
      return refuse(
        held.length
          ? `${firstName(staff)}'s shift was over its rule, so nobody needs to cover it.`
          : `${firstName(staff)} isn't scheduled ${when}, so there's nothing for ${firstName(cover)} to cover.`,
      );
    }
    const bookings = new Bookings(after);
    const added = [];
    for (const post of posts) {
      const blocker = findBlocker(bookings, cover, post);
      if (blocker) {
        const draft = `${staff.name} ${ABSENCE_SENTENCE[kind]} ${when}`;
        // Name who could take it instead, from the same ranking a fill would use.
        const could = rank(bookings, after.staff, post)
          .eligible.slice(0, 3)
          .map((c) => c.staff.name);
        const [best] = could;
        return refuse(
          `${describeBlocker(cover, post, blocker)}, so nothing changed and ${firstName(staff)} isn't logged out.${
            could.length ? ` ${listOf(could, 'or')} could take ${describePost(post)}.` : ''
          }`,
          [
            { label: `Log ${firstName(staff)} out, find cover`, message: draft },
            ...(best ? [{ label: `${best} covers`, message: `${draft}, ${best} covers` }] : []),
          ],
        );
      }
      const assignment = {
        ...post,
        staffId: cover.id,
        reason: `Covering for ${firstName(staff)} by request`,
      };
      bookings.book(assignment);
      added.push(assignment);
    }
    return done({ absences: [absence], remove: held, add: added }, `${summary}; ${firstName(cover)} covers`, {
      does: `${does}; ${firstName(cover)} covers`,
    });
  }
  const { added, gaps, notes: waiting } = fill(after, posts);
  const notes = held.length
    ? waiting
    : [`${firstName(staff)} isn't scheduled ${when}; this keeps them from being booked then.`, ...waiting];
  return done({ absences: [absence], remove: held, add: added }, summary, { gaps, notes, does });
}

/**
 * Takes back leave logged by mistake for `start`..`end`, keeping the days of a
 * longer stretch outside it. Nothing else moves: whoever covered keeps the shift,
 * and the person is simply bookable again.
 */
export function planEndLeave(
  world: World,
  staff: Staff,
  start: IsoDate,
  end: IsoDate,
  kind: AbsenceKind | null = null,
  shift: Shift | null = null,
): Plan {
  const when = `${span(start, end)}${shift ? ` ${shift}` : ''}`;
  const overlapping = world.absences.filter(
    (a) => a.staffId === staff.id && a.start <= end && start <= a.end,
  );
  // A named shift takes back leave logged for that shift; a whole day off isn't split.
  const logged = shift ? overlapping.filter((a) => a.shift === shift) : overlapping;
  const allDay = shift && !logged.length && overlapping.find((a) => a.shift === null);
  if (allDay) {
    const draft = `${staff.name} isn't out ${span(start, end)} after all`;
    return refuse(
      `${staff.name} is logged ${ABSENCE_PHRASE[allDay.kind]} all day ${span(allDay.start, allDay.end)}, not only the ${shift}, so nothing changed. To take back the whole day, say "${draft}".`,
      [{ label: `Not out ${span(start, end)}`, message: draft }],
    );
  }
  if (!logged.length) return refuse(`${staff.name} isn't logged out ${when}.`);
  // "Cancel her PTO" takes back PTO; leave recorded as something else is a different fact, so it stays.
  const other = kind && logged.find((a) => a.kind !== kind);
  if (other) {
    const draft = `${staff.name} isn't out ${when} after all`;
    return refuse(
      `${staff.name} is logged ${ABSENCE_PHRASE[other.kind]} ${span(other.start, other.end)}, not ${ABSENCE_PHRASE[kind]}, so nothing changed. If ${firstName(staff)} isn't out at all, say "${draft}".`,
      [{ label: `Not out ${when}`, message: draft }],
    );
  }
  const kept = logged.flatMap(({ id: _, ...a }) => [
    ...(a.start < start ? [{ ...a, end: addDays(start, -1) }] : []),
    ...(a.end > end ? [{ ...a, start: addDays(end, 1) }] : []),
  ]);
  const freed = [
    ...new Set(
      logged.map(
        (a) =>
          `${span(a.start < start ? start : a.start, a.end > end ? end : a.end)}${a.shift && !shift ? ` ${a.shift}` : ''}${shift ? ` ${shift}` : ''}`,
      ),
    ),
  ];
  const notes = [
    `Nobody else's shift changes. ${firstName(staff)} can be booked ${listOf(freed)} again; say "Put ${staff.name} on …" to do it.`,
  ];
  return done(
    { absencesRemoved: logged, absences: kept },
    `${staff.name} is no longer out ${listOf(freed)}`,
    { notes },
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
  if (aShift.shift === bShift.shift && aShift.role === bShift.role) {
    return refuse(`${firstName(a)} and ${firstName(b)} already work the same post that day.`);
  }

  // Each takes the post the other's leaving opens, judged with both of them off.
  const opens = opened(world, [aShift, bShift]);
  const postIn = (held: Assignment) =>
    opens.find((p) => p.shift === held.shift && p.role === held.role) ?? spare(held);
  const [toA, toB] = [postIn(bShift), postIn(aShift)];
  const bookings = new Bookings(without(world, [aShift, bShift]));
  for (const [person, post] of [
    [a, toA],
    [b, toB],
  ] as const) {
    const blocker = findBlocker(bookings, person, post);
    if (blocker) return refuse(`Can't swap: ${describeBlocker(person, post, blocker)}.`);
  }
  return done(
    {
      remove: [aShift, bShift],
      add: [
        { ...toA, staffId: a.id, reason: `Swapped with ${firstName(b)} by request` },
        { ...toB, staffId: b.id, reason: `Swapped with ${firstName(a)} by request` },
      ],
    },
    `Swapped ${firstName(a)} and ${firstName(b)} on ${formatDay(date)}`,
    { does: `Swaps ${firstName(a)} and ${firstName(b)} on ${formatDay(date)}` },
  );
}

/**
 * The post someone's leaving opens, or theirs as it is when they were over the
 * rule and leaving opens nothing (`needed` false).
 */
export function postLeftBy(world: World, held: Assignment): { post: Post; needed: boolean } {
  const [post] = opened(world, [held]);
  return post ? { post, needed: true } : { post: spare(held), needed: false };
}

/**
 * Whether `to` could take over `from`'s shift: the post that would be (the one
 * `from` leaving opens, or theirs as it is when it was over the rule) and the
 * first rule that stops them. The handoff plan and the cover question both use it.
 */
export function handoff(world: World, from: Assignment, to: Staff): { post: Post; blocker: Blocker | null } {
  const { post } = postLeftBy(world, from);
  if (to.id === from.staffId) return { post, blocker: { kind: 'same_day', shift: from.shift } };
  return { post, blocker: findBlocker(new Bookings(without(world, [from])), to, post) };
}

/**
 * Hands someone's shift to a named person or the best eligible one. No absence is
 * recorded. With nobody named and the shift over its rule, they just come off.
 * A named shift must be the one they work.
 */
export function planReplace(
  world: World,
  staff: Staff,
  date: IsoDate,
  replacement: Staff | null,
  shift: Shift | null = null,
): Plan {
  const current = bookingOn(world, staff, date);
  if (!current) return refuse(`${firstName(staff)} isn't scheduled ${formatDay(date)}.`);
  if (shift && current.shift !== shift) {
    return refuse(`${firstName(staff)} works ${formatShift(date, current.shift)}, not ${shift}.`);
  }
  const [freed] = opened(world, [current]);
  const when = formatShift(date, current.shift);
  if (!freed && !replacement) {
    return done({ remove: [current] }, `Took ${firstName(staff)} off ${when}`, {
      notes: [overNote(current)],
      does: `Takes ${firstName(staff)} off ${when}`,
    });
  }

  if (replacement) {
    if (replacement.id === staff.id) return refuse(`${firstName(staff)} already has that shift.`);
    const { post, blocker } = handoff(world, current, replacement);
    if (blocker)
      return refuse(`${describeBlocker(replacement, post, blocker)}, so ${firstName(staff)} stays on.`);
    return done(
      {
        remove: [current],
        add: [{ ...post, staffId: replacement.id, reason: `Took over from ${firstName(staff)} by request` }],
      },
      `${firstName(replacement)} took ${firstName(staff)}'s ${when}`,
      { does: `${firstName(replacement)} takes ${firstName(staff)}'s ${when}` },
    );
  }
  const post = freed ?? spare(current);
  const bookings = new Bookings(without(world, [current]));
  const eligible = pickable(world, rank(bookings, world.staff, post).eligible, post.date).filter(
    (c) => c.staff.id !== staff.id,
  );
  const taker = eligible[0]?.staff;
  if (!taker)
    return refuse(`Nobody else can take ${firstName(staff)}'s ${describePost(post)}, so they stay on.`);
  const reason = pickReason(eligible);
  return done(
    { remove: [current], add: [{ ...post, staffId: taker.id, reason }] },
    `${firstName(taker)} took ${firstName(staff)}'s ${when}`,
    { does: `${firstName(taker)} takes ${firstName(staff)}'s ${when}` },
  );
}

const overNote = (left: Assignment) =>
  `${formatShift(left.date, left.shift)} was over its ${ROLE_LABEL[left.role]} rule, so nobody needs to cover it.`;

export interface Target {
  date: IsoDate;
  shift: Shift;
  role: Role | null;
}

/**
 * The open post `staff` would get on `target`, checked as if they had already
 * left any shift they hold that day: certified posts first, the first they can
 * take. Assigning, the cover question and the one-move repair all use it.
 */
export function placement(
  world: World,
  staff: Staff,
  target: Target,
): { post: Post } | { reason: string; post?: Post; blocker?: Blocker } {
  const { date, shift } = target;
  const current = bookingOn(world, staff, date);
  if (current?.shift === shift)
    return { reason: `${firstName(staff)} is already on ${formatShift(date, shift)}` };
  const bookings = new Bookings(current ? without(world, [current]) : world);
  const fits = openPosts(world, [date])
    .filter((p) => p.shift === shift && (target.role === null || p.role === target.role))
    .sort(comparePosts);
  const [first] = fits;
  if (!first) {
    const what = target.role ? `${ROLE_LABEL[target.role]} post` : 'post';
    return { reason: `${formatShift(date, shift)} has no open ${what}` };
  }
  const tried = fits.map((p) => ({ p, blocker: findBlocker(bookings, staff, p) }));
  const fit = tried.find((t) => !t.blocker);
  if (fit) return { post: fit.p };
  // A certification one post needs says less than what stops them from every post (leave, rest).
  const { p, blocker } = tried.find((t) => t.blocker?.kind !== 'skill') ?? {
    p: first,
    blocker: tried[0]?.blocker,
  };
  if (!blocker) return { reason: 'That post is taken' };
  const why = describeBlocker(staff, p, blocker);
  // Working another shift that day is the first thing that stops them, whatever stops the move.
  if (!current) return { reason: why, post: p, blocker };
  const held = describeBlocker(staff, p, { kind: 'same_day', shift: current.shift });
  return { reason: `${held}; moved to ${shift}, ${why}`, post: p, blocker };
}

/**
 * Puts someone on an open post. If they already work that day it is a move, and
 * the post they leave needs a backfill: the named one or the best eligible. Both
 * or neither. Leaving a shift that was over its rule needs no backfill.
 */
export function planAssign(
  world: World,
  staff: Staff,
  target: Target,
  backfill: Staff | null,
  backfillShift: Shift | null = null,
): Plan {
  const { date, shift } = target;
  const place = placement(world, staff, target);
  if ('reason' in place) {
    const { post, blocker } = place;
    // Theirs to stretch: the manager says whether they've agreed, or asks.
    if (post && blocker && stretches(new Bookings(world), staff, post)) return askFirst(staff, post, blocker);
    const hint = place.reason.includes('no open') ? ' Raise the total first.' : '';
    return refuse(`${place.reason}.${hint}`);
  }
  const { post } = place;
  const current = bookingOn(world, staff, date);
  if (current && backfillShift && current.shift !== backfillShift) {
    return refuse(`${firstName(staff)} works ${formatShift(date, current.shift)}, not ${backfillShift}.`);
  }
  const placed = {
    ...post,
    staffId: staff.id,
    reason: current ? 'Moved here by request' : 'Assigned by request',
  };
  if (!current) {
    if (backfill)
      return refuse(
        `${firstName(staff)} isn't working ${formatDay(date)}, so nobody needs to cover for them.`,
      );
    return done({ add: [placed] }, `${firstName(staff)} on ${describePost(post)}`);
  }

  const [opening] = opened(world, [current]);
  if (!opening && !backfill) {
    return done(
      { remove: [current], add: [placed] },
      `Moved ${firstName(staff)} to ${formatShift(date, shift)}`,
      { notes: [overNote(current)], does: `Moves ${firstName(staff)} to ${formatShift(date, shift)}` },
    );
  }
  const bookings = new Bookings(without(world, [current]));
  bookings.book(placed);
  const freed = opening ?? spare(current);
  const eligible = pickable(world, rank(bookings, world.staff, freed).eligible, freed.date);
  if (backfill) {
    const blocker = findBlocker(bookings, backfill, freed);
    if (blocker)
      return refuse(
        `${describeBlocker(backfill, freed, blocker)}, so ${firstName(staff)} stays on ${current.shift}.`,
      );
  }
  const taker = backfill ?? eligible[0]?.staff;
  if (!taker) {
    return refuse(
      `Nobody can cover ${firstName(staff)}'s ${describePost(freed)}, so ${firstName(staff)} stays on ${current.shift}.`,
    );
  }
  const reason = backfill ? `Covering for ${firstName(staff)} by request` : pickReason(eligible);
  return done(
    { remove: [current], add: [placed, { ...freed, staffId: taker.id, reason }] },
    `Moved ${firstName(staff)} to ${formatShift(date, shift)}; ${firstName(taker)} covers ${freed.shift}`,
    {
      does: `Moves ${firstName(staff)} to ${formatShift(date, shift)}; ${firstName(taker)} covers ${freed.shift}`,
    },
  );
}

/**
 * A named person only a yes would put on `post`: a no they gave, their usual
 * days or their hours. Nothing is booked on the manager's naming alone; they say
 * whether the person agreed, or ask them.
 */
function askFirst(staff: Staff, post: Post, blocker: Blocker): Plan {
  const first = firstName(staff);
  const agreed = {
    message: answerCommand(staff, post, 'agreed'),
    call: { operation: 'agreed', input: { staff: staff.name, ...postOf(post) } },
  };
  if (blocker.kind === 'declined') {
    return refuse(`No change made. ${first} said no to ${describePost(post)}.`, [
      { label: `${first} changed their mind, book it`, ...agreed },
    ]);
  }
  return refuse(`No change made. ${describeBlocker(staff, post, blocker)}.`, [
    {
      label: `Ask ${first}`,
      message: askCommand(staff, post),
      call: { operation: 'ask_staff', input: { staff: staff.name, ...postOf(post) } },
    },
    { label: `${first} already agreed, book it`, ...agreed },
  ]);
}

/** "Ask Nina Shah to work Sun Dec 20 day RN": the command that drafts an ask. */
export function askCommand(staff: Staff, post: Post): string {
  return `Ask ${staff.name} to work ${shiftRole(post)}`;
}

/** "Nina Shah agreed to work Sun Dec 20 day RN": the command each answer to an ask reads as. */
export function answerCommand(staff: Staff, post: Post, answer: 'asked' | 'agreed' | 'declined'): string {
  if (answer === 'asked') return `I asked ${staff.name} about ${shiftRole(post)}`;
  return `${staff.name} ${answer === 'agreed' ? 'agreed to work' : 'said no to'} ${shiftRole(post)}`;
}

const shiftRole = (post: Post) => `${formatShift(post.date, post.shift)} ${ROLE_LABEL[post.role]}`;

/**
 * Books someone the manager says agreed to an open post: with `skill` given,
 * exactly that post, otherwise the first open one that fits, certified first.
 * Their agreement covers what's theirs to give, a no they gave before, their
 * usual availability and their contracted hours, and nothing else: a hard rule
 * refuses it as it would any booking. Nobody is contacted; the manager's word is
 * the record, kept in the reason.
 */
export function planAgreed(world: World, staff: Staff, target: Target & { skill?: Skill | null }): Plan {
  const { date, shift } = target;
  const fits = openPosts(world, [date])
    .filter(
      (p) =>
        p.shift === shift &&
        (target.role === null || p.role === target.role) &&
        (target.skill === undefined || p.skill === target.skill),
    )
    .sort(comparePosts);
  const [first] = fits;
  if (!first) {
    const what = target.role
      ? `${ROLE_LABEL[target.role]}${target.skill ? ` (${SKILL_LABEL[target.skill]})` : ''} post`
      : 'post';
    return refuse(`${formatShift(date, shift)} has no open ${what}, so nothing changed.`);
  }
  const bookings = new Bookings(world);
  for (const post of fits) {
    const stretched = findBlocker(bookings, staff, post) ? stretches(bookings, staff, post) : [];
    if (!stretched) continue;
    const reason = stretched.length
      ? `Agreed to pick up (${describeStretch(stretched, post).join('; ')})`
      : 'Agreed to pick up';
    return done(
      { add: [{ ...post, staffId: staff.id, reason }] },
      `${firstName(staff)} agreed to work ${describePost(post)}`,
    );
  }
  const blocker = findHardBlocker(bookings, staff, first);
  return refuse(
    `${blocker ? describeBlocker(staff, first, blocker) : 'That post is taken'}. A yes can take back a no and stretch usual availability or contracted hours, nothing else, so nothing changed.`,
  );
}

export interface Only {
  shifts: readonly Shift[] | null;
  roles: readonly Role[] | null;
  /** Leaves out posts on shifts already worked. */
  ahead?: (p: Post) => boolean;
}

/**
 * The open posts on `dates`, optionally only some shifts or roles, and what to
 * call them: "evening LPN shift". Filling and listing what's open both use it.
 */
export function openOnly(
  world: World,
  dates: readonly IsoDate[],
  only: Only,
): { posts: Post[]; what: string } {
  const posts = openPosts(world, dates).filter(
    (p) =>
      (!only.shifts || only.shifts.includes(p.shift)) &&
      (!only.roles || only.roles.includes(p.role)) &&
      (!only.ahead || only.ahead(p)),
  );
  const what = [only.shifts?.join('/'), only.roles?.map((r) => ROLE_LABEL[r]).join('/'), 'shift']
    .filter(Boolean)
    .join(' ');
  return { posts, what };
}

/** Fills the open posts on `dates`, optionally only some shifts or roles. */
export function planFill(world: World, dates: readonly IsoDate[], only: Only): Plan {
  const { posts, what } = openOnly(world, dates, only);
  const when = formatDates(dates);
  if (posts.length === 0) return refuse(`No open ${what}s ${when}.`);
  const { added, gaps, notes } = fill(world, posts);
  const open = plural(posts.length, `open ${what}`);
  return done(
    { add: added },
    added.length
      ? `Filled ${added.length} of ${open}, ${when}`
      : `Can't fill ${posts.length === 1 ? 'the' : 'any of the'} ${open}, ${when}, so nothing changed`,
    { gaps, notes, does: `Fills ${plural(added.length, what)}` },
  );
}

/** A new total for one role on one weekday shift, and optionally how many of them need a certification. */
export interface RuleTarget {
  weekday: Weekday;
  shift: Shift;
  role: Role;
  total: number;
  skilled?: { skill: Skill; count: number } | null;
}

/** "every day", "every weekday", "every Saturday and Sunday" */
export function everyWeekdays(weekdays: readonly Weekday[]): string {
  const days = [...new Set(weekdays)].sort();
  if (days.join('') === '1234567') return 'every day';
  if (days.join('') === '12345') return 'every weekday';
  return `every ${listOf(days.map((d) => WEEKDAY_NAMES[d - 1] ?? ''))}`;
}

/** Groups rule lines that differ only by weekday: "day CNA 2 → 3 every Saturday and Sunday". */
function describeByDays<T extends { weekday: Weekday }>(
  items: readonly T[],
  line: (item: T) => string,
): string {
  const groups = new Map<string, Weekday[]>();
  for (const item of items) groups.set(line(item), [...(groups.get(line(item)) ?? []), item.weekday]);
  return capitalized([...groups].map(([what, days]) => `${what} ${everyWeekdays(days)}`).join('; '));
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** "2", or "2 (1 memory care)" when the certified part is what changed. */
function describeCounts(before: RuleCounts, after: RuleCounts): [string, string] {
  const same = before.skill === after.skill && before.skilled === after.skilled;
  const show = (c: RuleCounts) =>
    same || !c.skill ? `${c.total}` : `${c.total} (${c.skilled} ${SKILL_LABEL[c.skill]})`;
  return [show(before), show(after)];
}

const sameSkilled = (a: RuleTarget['skilled'], b: RuleTarget['skilled']) =>
  a?.skill === b?.skill && a?.count === b?.count;

/** One requirement as it changes: weekly from `date` on, or on `date` alone. */
interface Changed {
  weekday: Weekday;
  date: IsoDate;
  shift: Shift;
  role: Role;
  every: boolean;
  before: RuleCounts;
  after: RuleCounts;
}

/**
 * Sets what shifts need. Without `only`, weekly rules from `from` on; with
 * `only`, an override on each of those dates that no weekly rule ever touches.
 * Demand is demand: a total the team can't meet is set, with the shortage
 * stated. One that would quietly drop a certification requirement is refused.
 * Lowering a total never takes anyone off: the notes say who is over and how to
 * release them. With `fillDates`, the openings on those dates for the rules
 * asked about are filled in the same change, whether or not their totals moved.
 */
export function planCoverage(
  world: World,
  targets: readonly RuleTarget[],
  options: {
    from: IsoDate;
    fillDates: readonly IsoDate[] | null;
    only?: readonly IsoDate[];
    /** Leaves out openings on shifts already worked. */
    ahead?: (p: Post) => boolean;
  },
): Plan {
  const { only } = options;
  const dateOf = (weekday: Weekday) =>
    only?.find((d) => weekdayOf(d) === weekday) ?? firstOn(options.from, weekday);
  const requested = new Map<string, RuleTarget>();
  for (const t of targets) {
    const seen = requested.get(ruleKey(t));
    if (seen && (seen.total !== t.total || !sameSkilled(seen.skilled, t.skilled))) {
      return refuse(
        `That gives ${WEEKDAY_NAMES[t.weekday - 1]} ${t.shift} ${ROLE_LABEL[t.role]} two different totals. Send one.`,
      );
    }
    requested.set(ruleKey(t), t);
  }

  const changes: Changed[] = [];
  const unchanged: RuleTarget[] = [];
  for (const t of requested.values()) {
    const role = ROLE_LABEL[t.role];
    const date = dateOf(t.weekday);
    // A weekly change is read and written at its own start, so Undo puts back exactly the row it replaced.
    const rule = only
      ? ruleFor(world, date, t.shift, t.role)
      : ruleAt(world.rules, { weekday: t.weekday, shift: t.shift, role: t.role }, options.from);
    const before = countsOf(rule);
    const day = only ? `${formatDay(date)} ${t.shift}` : `${WEEKDAY_NAMES[t.weekday - 1]} ${t.shift}`;
    // A count of zero for some other certification leaves this one as it is.
    const keeps = !t.skilled || (t.skilled.count === 0 && t.skilled.skill !== rule.skill);
    let after: RuleCounts;
    if (t.skilled && !keeps) {
      const { skill, count } = t.skilled;
      if (rule.skill && rule.skill !== skill && rule.skilled > 0) {
        const held = SKILL_LABEL[rule.skill];
        const again = only ? day : `Every ${day}`;
        return refuse(
          `${day} ${role} already needs ${rule.skilled} with ${held}, and a rule holds one certification. Keep ${held}, or drop it first and then send ${count} with ${SKILL_LABEL[skill]}?`,
          [
            { label: `Keep ${held}`, message: `${again} needs ${plural(t.total, role)}` },
            { label: `Drop ${held}`, message: `${again} needs ${plural(t.total, role)}, 0 with ${held}` },
          ],
        );
      }
      if (count > t.total) {
        return refuse(`${count} with ${SKILL_LABEL[skill]} is more than the ${t.total} ${role}s in all.`);
      }
      after = { total: t.total, skill: count ? skill : null, skilled: count };
    } else {
      if (rule.skill && t.total < rule.skilled) {
        return refuse(
          `${day} ${role} has ${plural(rule.skilled, 'post')} that ${rule.skilled === 1 ? 'needs' : 'need'} ${SKILL_LABEL[rule.skill]}. To go below that, also say how many still need it, like "…${t.total} ${role}s, ${t.total} with ${SKILL_LABEL[rule.skill]}".`,
        );
      }
      after = { total: t.total, skill: rule.skill, skilled: rule.skilled };
    }
    if (sameCounts(after, before)) unchanged.push(t);
    else
      changes.push({ weekday: t.weekday, date, shift: t.shift, role: t.role, every: !only, before, after });
  }

  const rules: RuleChange[] = changes
    .filter((c) => c.every)
    .map(({ weekday, shift, role, before, after }) => ({
      weekday,
      shift,
      role,
      from: options.from,
      before,
      after,
    }));
  const overrides: OverrideChange[] = changes
    .filter((c) => !c.every)
    .map(({ date, shift, role, after }) => {
      const held = overrideOn(world.overrides, date, shift, role);
      const weekly = weeklyRule(world.rules, date, shift, role);
      return {
        date,
        shift,
        role,
        before: held ? countsOf(held) : null,
        // Back to what the week says is no override at all.
        after: sameCounts(after, weekly) ? null : after,
      };
    });
  const after = afterEdit(world, edit({ rules, overrides }));
  const asked = (p: { date: IsoDate; shift: Shift; role: Role }) =>
    requested.has(ruleKey({ weekday: weekdayOf(p.date), shift: p.shift, role: p.role }));
  const openings = options.fillDates
    ? openPosts(after, options.fillDates).filter((p) => asked(p) && (!options.ahead || options.ahead(p)))
    : [];
  const already = unchanged.length
    ? `${describeByDays(unchanged, (t) => `${t.shift} ${ROLE_LABEL[t.role]} is already ${t.total}`)}.`
    : null;
  if (changes.length === 0 && openings.length === 0)
    return refuse(`Nothing to change. ${already ?? ''}`.trim());

  const touches = (p: { date: IsoDate; shift: Shift; role: Role }) =>
    changes.some(
      (c) =>
        c.shift === p.shift &&
        c.role === p.role &&
        (c.every ? weekdayOf(c.date) === weekdayOf(p.date) && p.date >= options.from : c.date === p.date),
    );
  const { added, gaps, notes: waiting } = fill(after, openings);
  const planned = afterEdit(world, edit({ rules, overrides, add: added }));
  const booked = [...new Set(world.assignments.map((a) => a.date))]
    .filter((d) => (only ? only.includes(d) : d >= options.from))
    .sort();
  const over = booked.flatMap((date) => coverageOn(planned, date).filter((c) => c.over > 0 && touches(c)));
  const notes = over.slice(0, 3).map((c) => {
    // Name someone whose leaving opens nothing, never the one holding the skilled post.
    const spare = c.assigned.findLast((a) => opened(planned, [a]).length === 0);
    const who = world.staff.find((s) => s.id === spare?.staffId);
    const release = who ? ` Say "take ${who.name} off ${formatDay(c.date)}" to release them.` : '';
    return `${formatShift(c.date, c.shift)}: ${plural(c.assigned.length, ROLE_LABEL[c.role])} booked, ${c.over} over the rule.${release}`;
  });
  if (over.length > 3)
    notes.push(`${plural(over.length - 3, 'more shift')} over the rule; the grid marks them.`);
  notes.push(...beyondRoster(after, changes), ...waiting);
  const start = only ? (only.toSorted()[0] ?? options.from) : options.from;
  if (changes.length && only) {
    const dates = changes.map((c) => c.date).toSorted();
    const weeks = [...new Set(dates.map(weekStartOf))].sort();
    notes.push(
      `For ${formatDates([...new Set(dates)])} only; every other week keeps its rule.`,
      ...weeks.map((w) => `${formatWeek(w)}: ${weekImpact(world, planned, touches, w, start)}.`),
    );
  } else if (changes.length) {
    const weeks = [
      ...new Set([
        weekStartOf(options.from),
        addDays(weekStartOf(options.from), 7),
        ...booked.map(weekStartOf),
      ]),
    ].sort();
    notes.push(
      `Takes effect ${formatDay(options.from)}; days before it keep what they needed.`,
      ...weeks.map((w) => `${formatWeek(w)}: ${weekImpact(world, planned, touches, w, options.from)}.`),
      'Every week after changes the same way.',
    );
  }
  if (already) notes.unshift(already);

  const say = (filled: string) => {
    const of = `${filled} ${added.length} of ${plural(openings.length, 'opening')}`;
    const line = (c: Changed) => {
      const [from, to] = describeCounts(c.before, c.after);
      return `${c.shift} ${ROLE_LABEL[c.role]} ${from} → ${to}`;
    };
    const changed = only
      ? capitalized(
          [...new Set(changes.map(line))]
            .map((what) => {
              const on = changes.filter((c) => line(c) === what).map((c) => c.date);
              return `${what} on ${formatDates(on)} only`;
            })
            .join('; '),
        )
      : `${describeByDays(changes, line)}, from ${formatDay(options.from)} on`;
    return changes.length
      ? `${changed}${openings.length ? `; ${of}` : ''}`
      : `${capitalized(of)}, ${formatDates([...new Set(openings.map((p) => p.date))].sort())}`;
  };
  const first = weekImpact(world, planned, touches, weekStartOf(start), start);
  return done({ rules, overrides, add: added }, say('filled'), {
    gaps,
    notes,
    does: changes.length ? `${say('fills')} · ${formatWeek(weekStartOf(start))}: ${first}` : say('fills'),
  });
}

/**
 * What a change does to one week, from the day it takes effect, against the
 * schedule as fully planned: posts it adds and how many of those stay open,
 * posts it removes, posts it opens without changing a total, like a
 * certification someone booked doesn't hold, and posts whose certification it
 * changes. A removed post is never counted as filled.
 */
function weekImpact(
  before: World,
  after: World,
  touches: (c: { date: IsoDate; shift: Shift; role: Role }) => boolean,
  week: IsoDate,
  from: IsoDate,
): string {
  const parts: string[] = [];
  const days = daysFrom(week < from ? from : week, addDays(week, 6));
  for (const role of ROLES) {
    const sum = (world: World, of: (c: Coverage) => number) =>
      days
        .flatMap((d) => coverageOn(world, d))
        .filter((c) => c.role === role && touches(c))
        .reduce((n, c) => n + of(c), 0);
    const open = (c: Coverage) => c.openSkilled + c.openGeneral;
    const required = sum(after, (c) => c.rule.total) - sum(before, (c) => c.rule.total);
    const opens = sum(after, open) - sum(before, open);
    const label = ROLE_LABEL[role];
    if (required > 0) {
      parts.push(
        `adds ${plural(required, `${label} post`)}${opens > 0 ? `, ${opens} open` : ', all booked'}`,
      );
    } else if (required < 0) {
      const over = sum(after, (c) => c.over) - sum(before, (c) => c.over);
      const which = [opens < 0 && `${-opens} open`, over > 0 && `${over} booked, now over the rule`].filter(
        Boolean,
      );
      parts.push(
        `removes ${plural(-required, `required ${label} post`)}${which.length ? ` (${which.join(', ')})` : ''}`,
      );
    } else if (opens !== 0) {
      const skilled = sum(after, (c) => c.openSkilled) - sum(before, (c) => c.openSkilled);
      const skill = days
        .flatMap((d) => coverageOn(after, d))
        .find((c) => c.role === role && touches(c) && c.rule.skill)?.rule.skill;
      const needing = skilled > 0 && skill ? `, needing ${SKILL_LABEL[skill]}` : '';
      parts.push(
        opens > 0
          ? `${plural(opens, `${label} post`)} newly open${needing}`
          : `${plural(-opens, `${label} post`)} no longer open`,
      );
    } else {
      // The same posts, a different mix: more or fewer of them need a certification.
      const certified = sum(after, (c) => c.rule.skilled) - sum(before, (c) => c.rule.skilled);
      const skill = [after, before]
        .flatMap((w) => days.flatMap((d) => coverageOn(w, d)))
        .find((c) => c.role === role && touches(c) && c.rule.skill)?.rule.skill;
      if (certified !== 0 && skill) {
        const n = Math.abs(certified);
        const need = `${n === 1 ? 'needs' : 'need'} ${SKILL_LABEL[skill]}`;
        parts.push(`${plural(n, `${label} post`)} ${certified > 0 ? `now ${need}` : `no longer ${need}`}`);
      }
    }
  }
  return parts.length ? parts.join('; ') : 'no change';
}

/**
 * Someone's usual days change from today, and fill and asks read the new ones.
 * Shifts already booked on days they no longer work stay booked: the notes name
 * them and how to release one.
 */
export function planAvailability(
  world: World,
  staff: Staff,
  change: { weekdays: readonly Weekday[]; shifts: readonly Shift[]; available: boolean },
  today: IsoDate,
): Plan {
  const same = (a: UsualShift, b: UsualShift) => a.weekday === b.weekday && a.shift === b.shift;
  const asked = change.weekdays.flatMap((weekday) => change.shifts.map((shift) => ({ weekday, shift })));
  const before = [...staff.availability];
  const moved = change.available
    ? asked.filter((w) => !before.some((b) => same(b, w)))
    : before.filter((b) => asked.some((w) => same(b, w)));
  const first = firstName(staff);
  if (!moved.length) {
    const already = change.available ? 'already works' : "doesn't work";
    return refuse(`${staff.name} ${already} ${usualShifts(asked)}, so nothing changed.`);
  }
  const after = change.available
    ? [...before, ...moved].sort(
        (a, b) => a.weekday - b.weekday || SHIFTS.indexOf(a.shift) - SHIFTS.indexOf(b.shift),
      )
    : before.filter((b) => !moved.some((w) => same(b, w)));
  const what = usualShifts(moved);
  const summary = change.available
    ? `${staff.name} can work ${what} from ${formatDay(today)}`
    : `${staff.name} no longer works ${what} from ${formatDay(today)}`;
  const kept = world.assignments
    .filter(
      (a) =>
        a.staffId === staff.id &&
        a.date >= today &&
        !after.some((w) => same(w, { weekday: weekdayOf(a.date), shift: a.shift })),
    )
    .sort(comparePosts);
  const notes = [
    `Usual days now: ${describeUsual(after) || 'none'}. Fill and asks use them from ${formatDay(today)}.`,
  ];
  if (kept.length) {
    const [one] = kept;
    notes.push(
      `${first} stays booked ${listOf(kept.map((a) => formatShift(a.date, a.shift)))}: usual days decide new bookings, not ones already made.${one ? ` Say "Take ${staff.name} off ${formatDay(one.date)}" to release one.` : ''}`,
    );
  }
  return done({ availability: [{ staffId: staff.id, before, after }] }, summary, { notes });
}

/** "Saturday and Sunday day and evening shifts", "Monday day and Tuesday night shifts" */
function usualShifts(windows: readonly UsualShift[]): string {
  const days = [...new Set(windows.map((w) => w.weekday))].sort();
  const shiftsOn = (d: Weekday) =>
    listOf(SHIFTS.filter((s) => windows.some((w) => w.weekday === d && w.shift === s)));
  const groups = new Map<string, Weekday[]>();
  for (const d of days) groups.set(shiftsOn(d), [...(groups.get(shiftsOn(d)) ?? []), d]);
  const parts = [...groups].map(
    ([shifts, on]) => `${listOf(on.map((d) => WEEKDAY_NAMES[d - 1] ?? ''))} ${shifts}`,
  );
  return `${listOf(parts)} shifts`;
}
