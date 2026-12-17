import { z } from 'zod';
import {
  absenceKindSchema,
  isoDateSchema,
  offerStatusSchema,
  roleSchema,
  shiftSchema,
  skillSchema,
  weekdaySchema,
  type Absence,
  type Assignment,
  type IsoDate,
  type Post,
  type Staff,
} from './model';

// The HTTP contract between the server and the web app, and the shapes stored as JSON in SQLite.

const postShape = {
  date: isoDateSchema,
  shift: shiftSchema,
  role: roleSchema,
  skill: skillSchema.nullable(),
};
const assignmentSchema = z.object({
  ...postShape,
  id: z.number().int(),
  staffId: z.string(),
  reason: z.string(),
});
const absenceSchema = z.object({
  id: z.number().int(),
  staffId: z.string(),
  start: isoDateSchema,
  end: isoDateSchema,
  kind: absenceKindSchema,
  shift: shiftSchema.nullable(),
});
const countsSchema = z.object({
  total: z.number().int(),
  skill: skillSchema.nullable(),
  skilled: z.number().int(),
});

const windowSchema = z.object({ weekday: weekdaySchema, shift: shiftSchema });

/** What one change wrote, with row ids, so it can be shown and reversed exactly. */
export const diffSchema = z.object({
  added: z.array(assignmentSchema),
  removed: z.array(assignmentSchema),
  absencesAdded: z.array(absenceSchema),
  absencesRemoved: z.array(absenceSchema),
  rules: z.array(
    z.object({
      weekday: weekdaySchema,
      shift: shiftSchema,
      role: roleSchema,
      from: isoDateSchema,
      before: countsSchema,
      after: countsSchema,
    }),
  ),
  overrides: z.array(
    z.object({
      date: isoDateSchema,
      shift: shiftSchema,
      role: roleSchema,
      before: countsSchema.nullable(),
      after: countsSchema.nullable(),
    }),
  ),
  offers: z.array(
    z.object({
      id: z.number().int(),
      staffId: z.string(),
      post: z.object(postShape),
      before: offerStatusSchema.nullable(),
      after: offerStatusSchema.nullable(),
    }),
  ),
  // Changes logged before availability could change have none.
  availability: z
    .array(z.object({ staffId: z.string(), before: z.array(windowSchema), after: z.array(windowSchema) }))
    .default([]),
});
export type Diff = z.infer<typeof diffSchema>;

/** An operation and its input, exactly as a button means it. */
const callSchema = z.object({ operation: z.string(), input: z.unknown() });
export type Call = z.infer<typeof callSchema>;

const choiceSchema = z.object({
  label: z.string(),
  message: z.string(),
  call: callSchema.optional(),
  /** The model wrote it, asking back: sent, it goes to the model, not the grammar. */
  model: z.literal(true).optional(),
});
/**
 * A complete message the manager could send next. The web app drafts it; it never
 * runs on click. With `call`, sending the draft unchanged runs that call, so a
 * button means exactly the post or answer it was made for, never a rereading of its text.
 */
export type Choice = z.infer<typeof choiceSchema>;

/**
 * One way to close a gap, with its human cost: who has to agree and which shifts
 * already on the schedule change. `message` is the command that makes it, sent
 * once those people have agreed.
 */
const fixSchema = choiceSchema.extend({
  /** Null when the way only works once the holder is off the post: it's shown, not drafted. */
  message: z.string().nullable(),
  text: z.string(),
  cost: z.string(),
  /** Asking someone to stretch, moving someone already booked, or cover from outside the team. */
  kind: z.enum(['ask', 'move', 'outside']),
});
export type FixView = z.infer<typeof fixSchema>;

/** Facts a reply carries beyond its text, stored with the message so its card rebuilds after a reload. */
export const detailsSchema = z.object({
  /** Posts still open after the change, each with why nobody could take it. */
  gaps: z.array(z.object({ ...postShape, count: z.number().int(), reason: z.string() })).optional(),
  /** Ways to close the first gap, fewest people first, each with a command to draft. */
  fixes: z.array(fixSchema).optional(),
  /** A follow-up command the manager can send. The web app drafts it; it never runs on click. */
  suggestion: choiceSchema.optional(),
  /** Alternatives offered with a question back, each a complete message. */
  choices: z.array(choiceSchema).optional(),
  /** A message asking someone to take a shift, for the manager to send themselves. */
  outreach: z
    .object({ to: z.string(), staffId: z.string(), post: z.object(postShape), text: z.string() })
    .optional(),
  /** A dated request for outside cover, for the manager to send to an agency or a sister community. */
  request: z.object({ post: z.object(postShape), text: z.string() }).optional(),
  /** What else a preview says, shown under its Apply: notes about the plan and the gap it leaves. */
  notes: z.array(z.string()).optional(),
  /**
   * Posts open on the days a staffing change touches once it's made, from
   * projected coverage: how many it opens (negative when it fills some), how
   * many in all, which days, and what they are ("memory care CNA", or "post").
   */
  open: z
    .object({ newly: z.number().int(), total: z.number().int(), on: z.string(), label: z.string() })
    .optional(),
  /** The preview this reply set aside. */
  cancels: z.number().int().optional(),
  /** On the manager's side: the button pressed, for a row the manager didn't type. */
  pressed: z.enum(['apply', 'cancel']).optional(),
  /** On the manager's side: a message the app wrote, sent as it was drafted. */
  drafted: z.literal(true).optional(),
  /** Why the grammar read a typed message in model mode: "Read locally: the model didn't answer (OpenAI returned 400)." */
  fallback: z.string().optional(),
  /**
   * A change planned and shown but not written. Every change starts as one: only
   * the manager's Apply on this message writes it, and Cancel sets it aside.
   */
  proposal: z
    .object({
      operation: z.string(),
      input: z.unknown(),
      /** Monday of the week on screen when it was proposed, where its weekdays resolve. */
      week: isoDateSchema,
      /** The newest change when it was planned. Apply writes only against the same schedule. */
      head: z.number().int(),
      summary: z.string(),
      /** What it would write; rows it would add have placeholder ids. */
      diff: diffSchema,
      /** The change Apply made, once it has. */
      applied: z.number().int().nullable(),
      /** Set aside by the manager; it can no longer be applied. */
      cancelled: z.boolean().optional(),
    })
    .optional(),
});
export type Details = z.infer<typeof detailsSchema>;
export type Proposal = NonNullable<Details['proposal']>;

export type HandledBy = 'local' | 'model' | 'fallback';

export interface ChangeView {
  id: number;
  kind: 'edit' | 'undo';
  summary: string;
  diff: Diff;
  /** The change an undo took back. */
  reverts: number | null;
}

export interface MessageView {
  id: number;
  at: string;
  role: 'user' | 'assistant';
  text: string;
  handledBy: HandledBy | null;
  change: ChangeView | null;
  details: Details;
}

/**
 * The one preview waiting for Apply or Cancel: the newest proposal, unless it was
 * applied or set aside. A newer preview replaces an older one, and replies in
 * between (a question, an ask) leave it waiting. The server and the web app both ask this.
 */
export function pendingProposal(messages: MessageView[]): { id: number; proposal: Proposal } | null {
  const m = messages.findLast((m) => m.details.proposal);
  const proposal = m?.details.proposal;
  return m && proposal && proposal.applied === null && !proposal.cancelled ? { id: m.id, proposal } : null;
}

/** Longer messages get a polite refusal; the composer stops at this length. */
export const MAX_MESSAGE = 500;

export const chatRequestSchema = z.object({
  message: z.string().trim().min(1).max(4000),
  /** The newest change the tab has seen. A turn from an older view is refused. */
  head: z.number().int().min(0),
  /** Monday of the week on screen, where bare weekdays resolve. */
  week: isoDateSchema,
  /** The message is one the app wrote (a button's draft or an example), sent unchanged: the grammar reads it, with no model call. */
  drafted: z.boolean().optional(),
});
export type ChatRequest = z.infer<typeof chatRequestSchema>;

export const applyRequestSchema = z.object({
  /** The assistant message holding the proposal. */
  proposal: z.number().int(),
  head: z.number().int().min(0),
  week: isoDateSchema,
});
export type ApplyRequest = z.infer<typeof applyRequestSchema>;

export const cancelRequestSchema = z.object({ proposal: z.number().int() });
export type CancelRequest = z.infer<typeof cancelRequestSchema>;

export interface ChatResponse {
  /** False when nothing could be done: a refusal, a question back or a stale tab. */
  ok: boolean;
  messages: MessageView[];
  head: number;
}

export interface ModeView {
  kind: 'local' | 'model';
  /** "Claude · claude-opus-5-5", or why the local interpreter is answering. */
  label: string;
}

export interface TranscriptView {
  mode: ModeView;
  messages: MessageView[];
}

export interface StaffView extends Staff {
  /** Hours booked in the week on screen. */
  hours: number;
}

/** One role on one dated shift: who holds it and how it stands against the rule. */
export interface CellView extends Post {
  /** Posts the rule or that date's override asks for, whoever is booked. */
  required: number;
  assigned: Assignment[];
  /** Ids of the people filling the certified posts. In a closed week, tiles show the tags as worked. */
  skilled: number[];
  /** Open posts still to come; a shift already worked has none, whatever it was short. */
  openSkilled: number;
  openGeneral: number;
  over: number;
  /** The shift is over: what it was short is history, kept apart from what's open. */
  settled: boolean;
  /** Posts a shift already worked went without. */
  missed: number;
  /** Ids of people booked on a shift still to come whose post nobody else could take without asking. */
  noBackup: number[];
}

export interface ScheduleView {
  week: IsoDate;
  today: IsoDate;
  /** Weeks before the current one are a record of what was worked, never edited. */
  closed: boolean;
  prevWeek: IsoDate | null;
  nextWeek: IsoDate | null;
  community: { name: string; tagline: string };
  staff: StaffView[];
  cells: CellView[];
  /** Required posts still to come this week that a rule starting this week took away. */
  removed: number;
  absences: Absence[];
  head: number;
  undo: { id: number; summary: string } | null;
}

/** A booked post by its assignment, or an open one by what it is. */
export const inspectQuerySchema = z.union([
  z.object({ assignment: z.coerce.number().int() }),
  z.object({ ...postShape, skill: skillSchema.nullable().default(null) }),
]);

export interface InspectView {
  /** The post that opens if its holder leaves, which can differ from the tile's certification. */
  post: Post;
  holder: number | null;
  /** False when the holder is over the rule, so nobody has to take it. */
  needed: boolean;
  /** Everyone who could take the post now, best first, each with the command that gives it to them. */
  options: { name: string; note: string; message: string }[];
  blocked: { name: string; why: string }[];
  /** When nobody can simply take it: who could be asked and the one same-day move, fewest people first. */
  fixes: FixView[];
  /** When nobody can take it and nothing would close it: what was searched. */
  noFix: string | null;
}
