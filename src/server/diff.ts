import { diffSchema, type Diff } from '../domain/api';
import type { Edit, IsoDate, RuleChange } from '../domain/model';
import type { Store } from './db';
import * as repo from './repo';

// Edits go in; diffs with row ids come out. A diff can be replayed backwards, which is all undo is.

/** Writes a plan's edit. Removals go first so a swap never trips the one-shift-a-day constraint. */
export function applyEdit(store: Store, edit: Edit): Diff {
  for (const a of edit.remove) repo.deleteAssignment(store, a.id);
  for (const a of edit.absencesRemoved) repo.deleteAbsence(store, a.id);
  for (const r of edit.rules) saveAfter(store, r);
  return {
    removed: edit.remove,
    added: edit.add.map((a) => repo.insertAssignment(store, a)),
    absencesAdded: edit.absences.map((a) => repo.insertAbsence(store, a)),
    absencesRemoved: edit.absencesRemoved,
    rules: edit.rules,
  };
}

export function applyDiff(store: Store, diff: Diff): void {
  for (const a of diff.removed) repo.deleteAssignment(store, a.id);
  for (const a of diff.absencesRemoved) repo.deleteAbsence(store, a.id);
  for (const r of diff.rules) saveAfter(store, r);
  for (const a of diff.absencesAdded) repo.insertAbsence(store, a);
  for (const a of diff.added) repo.insertAssignment(store, a);
}

function saveAfter(store: Store, r: RuleChange): void {
  repo.saveRule(store, { weekday: r.weekday, shift: r.shift, role: r.role, ...r.after });
}

export function invertDiff(diff: Diff): Diff {
  return {
    added: diff.removed,
    removed: diff.added,
    absencesAdded: diff.absencesRemoved,
    absencesRemoved: diff.absencesAdded,
    rules: diff.rules.map((r) => ({ ...r, before: r.after, after: r.before })),
  };
}

/** The earliest date a diff touches. Rules are per weekday, so they have none. */
export function earliestDate(diff: Diff): IsoDate | null {
  const dates = [
    ...[...diff.added, ...diff.removed].map((a) => a.date),
    ...[...diff.absencesAdded, ...diff.absencesRemoved].map((a) => a.start),
  ];
  return dates.sort()[0] ?? null;
}

/** What `edit` would write, with placeholder ids for the rows it adds. A preview shows this and Apply compares against it. */
export function plannedDiff(edit: Edit): Diff {
  return diffSchema.parse({
    removed: edit.remove,
    added: edit.add.map((a, i) => ({ ...a, id: -1 - i })),
    absencesAdded: edit.absences.map((a, i) => ({ ...a, id: -1 - i })),
    absencesRemoved: edit.absencesRemoved,
    rules: edit.rules,
  });
}

export function isEmptyEdit(edit: Edit): boolean {
  return (
    !edit.add.length &&
    !edit.remove.length &&
    !edit.absences.length &&
    !edit.absencesRemoved.length &&
    !edit.rules.length
  );
}
