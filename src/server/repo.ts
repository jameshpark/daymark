import { z } from 'zod';
import {
  detailsSchema,
  diffSchema,
  type ChangeView,
  type Details,
  type Diff,
  type HandledBy,
  type MessageView,
} from '../domain/api';
import {
  absenceKindSchema,
  employmentSchema,
  isoDateSchema,
  offerStatusSchema,
  roleSchema,
  shiftSchema,
  skillSchema,
  weekdaySchema,
  type Absence,
  type AbsenceDraft,
  type Assignment,
  type AssignmentDraft,
  type CoverageRule,
  type IsoDate,
  type Offer,
  type OfferDraft,
  type OfferStatus,
  type OverrideChange,
  type Staff,
  type UsualShift,
  type World,
} from '../domain/model';
import type { Store } from './db';

// Rows in and out. Every row is parsed on the way out, so the rest of the app gets real domain types.

const staffRow = z.object({
  id: z.string(),
  name: z.string(),
  employment: employmentSchema,
  max_hours: z.number().int(),
  preferred_shift: shiftSchema.nullable(),
});
const roleRow = z.object({ staff_id: z.string(), role: roleSchema });
const skillRow = z.object({ staff_id: z.string(), skill: skillSchema });
const availabilityRow = z.object({ staff_id: z.string(), weekday: weekdaySchema, shift: shiftSchema });
const absenceRow = z.object({
  id: z.number().int(),
  staff_id: z.string(),
  start_date: isoDateSchema,
  end_date: isoDateSchema,
  kind: absenceKindSchema,
});
const ruleRow = z.object({
  weekday: weekdaySchema,
  shift: shiftSchema,
  role: roleSchema,
  effective_from: isoDateSchema,
  total: z.number().int(),
  skill: skillSchema.nullable(),
  skilled: z.number().int(),
});
const overrideRow = z.object({
  date: isoDateSchema,
  shift: shiftSchema,
  role: roleSchema,
  total: z.number().int(),
  skill: skillSchema.nullable(),
  skilled: z.number().int(),
});
const assignmentRow = z.object({
  id: z.number().int(),
  date: isoDateSchema,
  shift: shiftSchema,
  role: roleSchema,
  skill: skillSchema.nullable(),
  staff_id: z.string(),
  reason: z.string(),
});

const offerRow = z.object({
  id: z.number().int(),
  staff_id: z.string(),
  date: isoDateSchema,
  shift: shiftSchema,
  role: roleSchema,
  skill: skillSchema.nullable(),
  holder_id: z.string().nullable(),
  kind: absenceKindSchema.nullable(),
  status: offerStatusSchema,
});

function listStaff(store: Store): Staff[] {
  const roles = store.all(
    'SELECT staff_id, role FROM staff_role ORDER BY is_primary DESC, role',
    null,
    roleRow,
  );
  const skills = store.all('SELECT staff_id, skill FROM staff_skill ORDER BY skill', null, skillRow);
  const windows = store.all('SELECT * FROM availability ORDER BY weekday, shift', null, availabilityRow);
  return store.all('SELECT * FROM staff ORDER BY name', null, staffRow).map((s) => ({
    id: s.id,
    name: s.name,
    employment: s.employment,
    maxHours: s.max_hours,
    preferredShift: s.preferred_shift,
    roles: roles.filter((r) => r.staff_id === s.id).map((r) => r.role),
    skills: skills.filter((k) => k.staff_id === s.id).map((k) => k.skill),
    availability: windows
      .filter((w) => w.staff_id === s.id)
      .map(({ weekday, shift }) => ({ weekday, shift })),
  }));
}

/** Loads every row. A few hundred at this size, so each turn plans against the whole picture. */
export function loadWorld(store: Store): World {
  return {
    staff: listStaff(store),
    rules: store
      .all('SELECT * FROM coverage_rule ORDER BY weekday, shift, role, effective_from', null, ruleRow)
      .map(({ effective_from, ...r }) => ({ ...r, from: effective_from })),
    overrides: store.all('SELECT * FROM coverage_override ORDER BY date, shift, role', null, overrideRow),
    absences: store
      .all('SELECT * FROM absence ORDER BY start_date, id', null, absenceRow)
      .map((a) => ({ id: a.id, staffId: a.staff_id, start: a.start_date, end: a.end_date, kind: a.kind })),
    assignments: store
      .all('SELECT * FROM assignment ORDER BY date, id', null, assignmentRow)
      .map(({ staff_id, ...a }) => ({ ...a, staffId: staff_id })),
    offers: store.all('SELECT * FROM offer ORDER BY id', null, offerRow).map((o) => ({
      id: o.id,
      staffId: o.staff_id,
      post: { date: o.date, shift: o.shift, role: o.role, skill: o.skill },
      holderId: o.holder_id,
      kind: o.kind,
      status: o.status,
    })),
  };
}

/** Records that the manager asked someone about a post. */
export function insertOffer(store: Store, o: OfferDraft): Offer {
  const { post } = o;
  const id = store.run(
    "INSERT INTO offer (at, staff_id, date, shift, role, skill, holder_id, kind, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'asked')",
    [new Date().toISOString(), o.staffId, post.date, post.shift, post.role, post.skill, o.holderId, o.kind],
  );
  return { ...o, id, status: 'asked' };
}

export function saveOfferStatus(store: Store, id: number, status: OfferStatus): void {
  store.run('UPDATE offer SET status = ? WHERE id = ?', [status, id]);
}

/** The demo's today, when the database was seeded as a demo. */
export function storedToday(store: Store): IsoDate | null {
  const [row] = store.all('SELECT today FROM clock', null, z.object({ today: isoDateSchema }));
  return row?.today ?? null;
}

export function saveToday(store: Store, today: IsoDate): void {
  store.run('INSERT OR REPLACE INTO clock VALUES (1, ?)', [today]);
}

export function insertStaff(store: Store, staff: Staff): void {
  store.run('INSERT INTO staff VALUES (?, ?, ?, ?, ?)', [
    staff.id,
    staff.name,
    staff.employment,
    staff.maxHours,
    staff.preferredShift,
  ]);
  staff.roles.forEach((role, i) =>
    store.run('INSERT INTO staff_role VALUES (?, ?, ?)', [staff.id, role, i === 0 ? 1 : 0]),
  );
  for (const skill of staff.skills) store.run('INSERT INTO staff_skill VALUES (?, ?)', [staff.id, skill]);
  for (const w of staff.availability) {
    store.run('INSERT INTO availability VALUES (?, ?, ?)', [staff.id, w.weekday, w.shift]);
  }
}

/** Replaces someone's usual availability. */
export function replaceAvailability(store: Store, staffId: string, windows: readonly UsualShift[]): void {
  store.run('DELETE FROM availability WHERE staff_id = ?', [staffId]);
  for (const w of windows)
    store.run('INSERT INTO availability VALUES (?, ?, ?)', [staffId, w.weekday, w.shift]);
}

export function saveRule(store: Store, r: CoverageRule): void {
  store.run('INSERT INTO coverage_rule VALUES (?, ?, ?, ?, ?, ?, ?)', [
    r.weekday,
    r.shift,
    r.role,
    r.from,
    r.total,
    r.skill,
    r.skilled,
  ]);
}

/** Replaces every row for one weekday shift and role. */
export function replaceRules(
  store: Store,
  key: Pick<CoverageRule, 'weekday' | 'shift' | 'role'>,
  rows: readonly CoverageRule[],
): void {
  store.run('DELETE FROM coverage_rule WHERE weekday = ? AND shift = ? AND role = ?', [
    key.weekday,
    key.shift,
    key.role,
  ]);
  for (const r of rows) saveRule(store, r);
}

/** Sets one date's counts for a shift and role, or with null puts the weekly rule back. */
export function saveOverride(store: Store, o: OverrideChange): void {
  store.run('DELETE FROM coverage_override WHERE date = ? AND shift = ? AND role = ?', [
    o.date,
    o.shift,
    o.role,
  ]);
  if (!o.after) return;
  store.run('INSERT INTO coverage_override VALUES (?, ?, ?, ?, ?, ?)', [
    o.date,
    o.shift,
    o.role,
    o.after.total,
    o.after.skill,
    o.after.skilled,
  ]);
}

/** Inserts an absence, or restores a deleted one under its old id. */
export function insertAbsence(store: Store, a: AbsenceDraft & { id?: number }): Absence {
  const id = store.run('INSERT INTO absence VALUES (?, ?, ?, ?, ?)', [
    a.id ?? null,
    a.staffId,
    a.start,
    a.end,
    a.kind,
  ]);
  return { ...a, id };
}

export function deleteAbsence(store: Store, id: number): void {
  store.run('DELETE FROM absence WHERE id = ?', [id]);
}

/** Inserts an assignment, or restores a deleted one under its old id. */
export function insertAssignment(store: Store, a: AssignmentDraft & { id?: number }): Assignment {
  const id = store.run('INSERT INTO assignment VALUES (?, ?, ?, ?, ?, ?, ?)', [
    a.id ?? null,
    a.date,
    a.shift,
    a.role,
    a.skill,
    a.staffId,
    a.reason,
  ]);
  return { ...a, id };
}

export function deleteAssignment(store: Store, id: number): void {
  store.run('DELETE FROM assignment WHERE id = ?', [id]);
}

const changeRow = z.object({
  id: z.number().int(),
  kind: z.enum(['edit', 'undo']),
  summary: z.string(),
  diff: z.string(),
  reverts: z.number().int().nullable(),
});
const messageRow = z.object({
  id: z.number().int(),
  at: z.string(),
  role: z.enum(['user', 'assistant']),
  text: z.string(),
  handled_by: z.enum(['local', 'model', 'fallback']).nullable(),
  details: z.string(),
  change_id: z.number().int().nullable(),
});

const parseDiff = (json: string): Diff => diffSchema.parse(JSON.parse(json));

export function insertChange(
  store: Store,
  change: { kind: 'edit' | 'undo'; summary: string; diff: Diff; reverts: number | null },
): ChangeView {
  const id = store.run('INSERT INTO change (at, kind, summary, diff, reverts) VALUES (?, ?, ?, ?, ?)', [
    new Date().toISOString(),
    change.kind,
    change.summary,
    JSON.stringify(change.diff),
    change.reverts,
  ]);
  return { id, kind: change.kind, summary: change.summary, diff: change.diff, reverts: change.reverts };
}

/** The newest change id. A tab that saw an older one is looking at a stale schedule. */
export function headChange(store: Store): number {
  return (
    store.all('SELECT COALESCE(MAX(id), 0) AS id FROM change', null, z.object({ id: z.number().int() }))[0]
      ?.id ?? 0
  );
}

/** The newest edit that hasn't been undone. Undo walks back through edits in order. */
export function undoTarget(store: Store): ChangeView | null {
  const [row] = store.all(
    `SELECT id, kind, summary, diff, reverts FROM change c
     WHERE kind = 'edit' AND NOT EXISTS (SELECT 1 FROM change u WHERE u.reverts = c.id)
     ORDER BY id DESC LIMIT 1`,
    null,
    changeRow,
  );
  return row ? { ...row, diff: parseDiff(row.diff) } : null;
}

export function insertMessage(
  store: Store,
  m: {
    role: 'user' | 'assistant';
    text: string;
    handledBy: HandledBy | null;
    changeId: number | null;
    details: Details;
  },
): number {
  return store.run(
    'INSERT INTO message (at, role, text, change_id, handled_by, details) VALUES (?, ?, ?, ?, ?, ?)',
    [new Date().toISOString(), m.role, m.text, m.changeId, m.handledBy, JSON.stringify(m.details)],
  );
}

/** The details stored on one message, or null when there is no such message. */
export function messageDetails(store: Store, id: number): Details | null {
  const [row] = store.all(
    'SELECT details FROM message WHERE id = ?',
    [id],
    messageRow.pick({ details: true }),
  );
  return row ? detailsSchema.parse(JSON.parse(row.details)) : null;
}

export function saveDetails(store: Store, id: number, details: Details): void {
  store.run('UPDATE message SET details = ? WHERE id = ?', [JSON.stringify(details), id]);
}

/**
 * The last few messages the manager typed, oldest first. Replies stay out (they
 * name people and shifts), and so do Apply and Cancel, which only pressed a button.
 */
export function recentRequests(store: Store, limit: number): string[] {
  return store
    .all(
      "SELECT text, details FROM message WHERE role = 'user' ORDER BY id DESC",
      null,
      messageRow.pick({ text: true, details: true }),
    )
    .filter((m) => !detailsSchema.parse(JSON.parse(m.details)).pressed)
    .slice(0, limit)
    .map((m) => m.text)
    .reverse();
}

/** The transcript, oldest first, each reply with the change it made. */
export function listMessages(store: Store, afterId = 0): MessageView[] {
  const changes = new Map(
    store
      .all(
        'SELECT id, kind, summary, diff, reverts FROM change WHERE id IN (SELECT change_id FROM message WHERE id > ?)',
        [afterId],
        changeRow,
      )
      .map((c) => [c.id, { ...c, diff: parseDiff(c.diff) }]),
  );
  return store.all('SELECT * FROM message WHERE id > ? ORDER BY id', [afterId], messageRow).map((m) => ({
    id: m.id,
    at: m.at,
    role: m.role,
    text: m.text,
    handledBy: m.handled_by,
    details: detailsSchema.parse(JSON.parse(m.details)),
    change: m.change_id === null ? null : (changes.get(m.change_id) ?? null),
  }));
}
