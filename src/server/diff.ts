import { diffSchema, type Diff } from '../domain/api';
import { daysFrom } from '../domain/dates';
import { pastDay, settled, type Edit, type IsoDate, type RuleChange, type Shift } from '../domain/model';
import { firstOn, withRule } from '../scheduler/coverage';
import type { Store } from './db';
import * as repo from './repo';

// Edits go in; diffs with row ids come out. A diff can be replayed backwards, which is all undo is.

/** Writes a plan's edit. Removals go first so a swap never trips the one-shift-a-day constraint. */
export function applyEdit(store: Store, edit: Edit): Diff {
  for (const a of edit.remove) repo.deleteAssignment(store, a.id);
  for (const a of edit.absencesRemoved) repo.deleteAbsence(store, a.id);
  for (const r of edit.rules) saveAfter(store, r);
  for (const o of edit.overrides) repo.saveOverride(store, o);
  for (const a of edit.availability) repo.replaceAvailability(store, a.staffId, a.after);
  return {
    removed: edit.remove,
    added: edit.add.map((a) => repo.insertAssignment(store, a)),
    absencesAdded: edit.absences.map((a) => repo.insertAbsence(store, a)),
    absencesRemoved: edit.absencesRemoved,
    rules: edit.rules,
    overrides: edit.overrides,
    availability: edit.availability,
    offers: edit.offers.map((o) => ({ ...o, id: repo.saveOffer(store, o) })),
  };
}

export function applyDiff(store: Store, diff: Diff): void {
  for (const a of diff.removed) repo.deleteAssignment(store, a.id);
  for (const a of diff.absencesRemoved) repo.deleteAbsence(store, a.id);
  for (const r of diff.rules) saveAfter(store, r);
  for (const o of diff.overrides) repo.saveOverride(store, o);
  for (const a of diff.availability) repo.replaceAvailability(store, a.staffId, a.after);
  for (const a of diff.absencesAdded) repo.insertAbsence(store, a);
  for (const a of diff.added) repo.insertAssignment(store, a);
  for (const o of diff.offers) repo.saveOffer(store, o);
}

function saveAfter(store: Store, r: RuleChange): void {
  const rules = withRule(repo.loadWorld(store).rules, r);
  repo.replaceRules(
    store,
    r,
    rules.filter((x) => x.weekday === r.weekday && x.shift === r.shift && x.role === r.role),
  );
}

export function invertDiff(diff: Diff): Diff {
  return {
    added: diff.removed,
    removed: diff.added,
    absencesAdded: diff.absencesRemoved,
    absencesRemoved: diff.absencesAdded,
    rules: diff.rules.map((r) => ({ ...r, before: r.after, after: r.before })).reverse(),
    overrides: diff.overrides.map((o) => ({ ...o, before: o.after, after: o.before })),
    offers: diff.offers.map((o) => ({ ...o, before: o.after, after: o.before })),
    availability: diff.availability.map((a) => ({ ...a, before: a.after, after: a.before })),
  };
}

/**
 * The first shift a diff books, frees, asks about or changes the need for that
 * has already ended, or the first day of leave it changes whose shifts have all
 * ended (no shift). Nothing writes to the record of what was worked: every
 * change is checked with this before it's made, and Undo before it reverses one.
 */
export function firstSettled(
  now: { today: IsoDate; hour: number },
  diff: Diff,
): { date: IsoDate; shift: Shift | null } | null {
  const shifts = [
    ...[...diff.added, ...diff.removed, ...diff.offers.map((o) => o.post), ...diff.overrides],
    ...diff.rules.map((r) => ({ date: firstOn(r.from, r.weekday), shift: r.shift })),
  ];
  const touched = [
    // A day that's past is said as the day, whichever of its shifts was touched.
    ...shifts
      .filter((p) => settled(now, p.date, p.shift))
      .map((p) => ({ date: p.date, shift: pastDay(now, p.date) ? null : p.shift })),
    ...changedLeave(diff)
      .filter((d) => pastDay(now, d))
      .map((date) => ({ date, shift: null })),
  ];
  return touched.sort((a, b) => a.date.localeCompare(b.date))[0] ?? null;
}

/** Days someone is away on one side of the diff and not the other. */
function changedLeave(diff: Diff): IsoDate[] {
  const days = (rows: Diff['absencesAdded']) =>
    rows.flatMap((a) => daysFrom(a.start, a.end).map((d) => `${a.staffId} ${a.kind} ${d}`));
  const [was, now] = [days(diff.absencesRemoved), days(diff.absencesAdded)];
  const only = (a: string[], b: string[]) => a.filter((key) => !b.includes(key));
  return [...only(was, now), ...only(now, was)].map((key) => key.slice(-10));
}

/** What `edit` would write, with placeholder ids for the rows it adds. A preview shows this and Apply compares against it. */
export function plannedDiff(edit: Edit): Diff {
  return diffSchema.parse({
    removed: edit.remove,
    added: edit.add.map((a, i) => ({ ...a, id: -1 - i })),
    absencesAdded: edit.absences.map((a, i) => ({ ...a, id: -1 - i })),
    absencesRemoved: edit.absencesRemoved,
    rules: edit.rules,
    overrides: edit.overrides,
    availability: edit.availability,
    offers: edit.offers.map((o, i) => ({ ...o, id: o.id ?? -1 - i })),
  });
}

/** An edit is empty when every part of it is. */
export function isEmptyEdit(edit: Edit): boolean {
  return Object.values(edit).every((rows: unknown[]) => !rows.length);
}
