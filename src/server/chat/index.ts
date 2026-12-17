import {
  MAX_MESSAGE,
  pendingProposal,
  type ApplyRequest,
  type CancelRequest,
  type ChatRequest,
  type ChatResponse,
  type Choice,
  type ModeView,
} from '../../domain/api';
import { localIsoDate, weekStartOf } from '../../domain/dates';
import type { World } from '../../domain/model';
import type { ChatConfig } from '../config';
import type { Store } from '../db';
import { isEmptyEdit, plannedDiff } from '../diff';
import {
  choices,
  execute,
  isOperation,
  OPERATIONS,
  withTrade,
  type Context,
  type OperationName,
} from '../operations';
import { headChange, listMessages, loadWorld, messageDetails, recentRequests, undoTarget } from '../repo';
import { ROLE_LABEL, SKILL_LABEL } from '../../domain/model';
import { plural } from '../../domain/text';
import { runTurn, type Outcome } from '../turn';
import { read, type Interpretation, type Reading } from './local';
import { createTranslator, describeFailure, translate, type Translator } from './model';

const UNDO =
  /^(please )?(undo|revert|roll ?back)( (that|it|the last change|my last change|last change))?[.!]*$/i;
/**
 * Sets aside the preview waiting for Apply, whatever was asked since. It never
 * undoes: with nothing waiting it says so and points at Undo.
 */
const CANCEL =
  /^(ok,? |okay,? |please )?(cancel|never ?mind|scrap|drop|discard|forget)( (that|it|this|the change|that change|the last change|my last change|last change))?(,? please)?[.!]*$/i;

/** The manager's earlier messages the model sees, for "her" and "that day". Replies are never sent. */
export const HISTORY = 4;

export interface Chat {
  mode: ModeView;
  /** Null when the local interpreter reads every message. */
  translator: Translator | null;
}

export function createChat(config: ChatConfig): Chat {
  if (config.kind === 'local') {
    return { mode: { kind: 'local', label: `Local interpreter · ${config.reason}` }, translator: null };
  }
  const translator = createTranslator(config);
  return { mode: { kind: 'model', label: translator.label }, translator };
}

function contextFor(week: string, now: Date): Context {
  const today = localIsoDate(now);
  return { today, week: weekStartOf(week), from: weekStartOf(today) };
}

const answer = (interpretation: Extract<Interpretation, { kind: 'reply' }>): Outcome => ({
  kind: 'reply',
  ok: false,
  text: interpretation.text,
  details: choices(interpretation.choices ?? []),
});

/** A complete local reading: a command the grammar read in full, or a question it can answer. */
function decide(interpretation: Interpretation, reading: Reading, ctx: Context) {
  return (world: World): Outcome => {
    if (interpretation.kind === 'reply') return answer(interpretation);
    if (reading.intent !== 'command' && !OPERATIONS[interpretation.name].readOnly) {
      return { kind: 'reply', ok: false, text: "That reads like a question, so I haven't changed anything." };
    }
    return execute(interpretation.name, interpretation.input, world, ctx);
  };
}

/**
 * The preview's first line, the one the manager decides on: what it does, then
 * what it leaves for them. "Fills 2 shifts · 1 RN still open · 3 people to ask · 1 possible move".
 */
function headline(outcome: Write): string {
  const { gaps = [], fixes = [] } = outcome.details ?? {};
  const open = gaps.reduce((n, g) => n + g.count, 0);
  const [first] = gaps;
  const alike = first && gaps.every((g) => g.role === first.role && g.skill === first.skill);
  const post = alike
    ? `${ROLE_LABEL[first.role]}${first.skill ? ` (${SKILL_LABEL[first.skill]})` : ''}`
    : 'post';
  const asks = fixes.filter((f) => f.kind === 'ask').length;
  const moves = fixes.filter((f) => f.kind === 'move').length;
  return [
    outcome.does,
    open && `${plural(open, post)} still open`,
    asks && `${plural(asks, 'person', 'people')} to ask`,
    moves && plural(moves, 'possible move'),
  ]
    .filter(Boolean)
    .join(' · ');
}

type Write = Extract<Outcome, { kind: 'write' }>;

/**
 * Every change comes back as this: planned, shown in full and not written. Its
 * card lists what it adds and removes, the gaps it leaves with the ways to close
 * them, and who has to hear about it. Only the manager's Apply on this message
 * writes it.
 */
function preview(
  call: { name: OperationName; input: unknown },
  outcome: Write,
  week: string,
  head: number,
  lead = '',
): Outcome {
  // Nothing to write, but what it found still stands: the gap and the ways to close it.
  if (isEmptyEdit(outcome.edit))
    return { kind: 'reply', ok: false, text: outcome.text, details: outcome.details };
  // A preview's action is its Apply; anything it suggests waits for the change to be written.
  const details = { ...outcome.details };
  delete details.suggestion;
  return {
    kind: 'reply',
    ok: true,
    text: `${lead}${headline(outcome)}`,
    details: {
      ...details,
      ...(outcome.notes.length && { notes: outcome.notes }),
      proposal: {
        operation: call.name,
        input: call.input,
        week,
        head,
        summary: outcome.summary,
        diff: plannedDiff(outcome.edit),
        applied: null,
      },
    },
  };
}

/** What was read, planned against the schedule as the turn commits. Reads answer; a change comes back as a preview. */
function propose(interpretation: Interpretation, reading: Reading, ctx: Context, head: number) {
  return (world: World): Outcome => {
    const outcome = decide(interpretation, reading, ctx)(world);
    if (outcome.kind !== 'write' || interpretation.kind !== 'call') return outcome;
    return preview(interpretation, withTrade(world, outcome), ctx.week, head);
  };
}

const waiting = (store: Store) => pendingProposal(listMessages(store))?.id ?? null;

const bare = (text: string) =>
  text
    .toLowerCase()
    .replace(/[.!?]+$/, '')
    .trim();

/** "night" right after "Which shift?" is that choice: an answer that is exactly one of the last reply's choices sends it. */
function chosen(store: Store, message: string): Choice | null {
  const last = listMessages(store).at(-1);
  // "Nina said no?" asks about the answer a button would record.
  if (last?.role !== 'assistant' || /\?\s*$/.test(message)) return null;
  return (
    last.details.choices?.find((c) => bare(c.label) === bare(message) || bare(c.message) === bare(message)) ??
    null
  );
}

function nothingToCancel(store: Store): Outcome {
  const target = undoTarget(store);
  return {
    kind: 'reply',
    ok: false,
    text: target
      ? `No preview is waiting, so there's nothing to cancel. Applied changes stay until you undo them: Undo takes back "${target.summary}".`
      : "No preview is waiting, so there's nothing to cancel.",
  };
}

/**
 * One chat message in, one committed turn out, and never a change to the
 * schedule: a change comes back as a preview, and only Apply writes it. Undo is
 * the one message that writes, and "cancel" sets a waiting preview aside. The
 * local grammar reads every message first, with no model call; what it reads in
 * full it plans or answers, and what it reads but can't settle ("Monday or
 * Tuesday", "at least 3") gets its question back. Otherwise the model reads it
 * into the same typed operations. A model failure falls back to the local
 * interpreter and says so on the reply. The model call happens before the turn
 * opens, so a slow answer meets the head check like any other stale tab.
 */
export async function respond(
  store: Store,
  translator: Translator | null,
  request: ChatRequest,
  now = new Date(),
): Promise<ChatResponse> {
  const ctx = contextFor(request.week, now);
  const message = request.message.trim();
  const turn = { message, head: request.head, handledBy: 'local' as const };

  if (message.length > MAX_MESSAGE) {
    const text = `That's over ${MAX_MESSAGE} characters. Send one change at a time.`;
    return runTurn(store, turn, () => ({ kind: 'reply', ok: false, text }));
  }
  if (CANCEL.test(message)) {
    return runTurn(store, turn, () => {
      const id = waiting(store);
      return id === null ? nothingToCancel(store) : dismiss(store, id);
    });
  }
  if (UNDO.test(message)) return runTurn(store, turn, () => ({ kind: 'undo', today: ctx.today }));

  const choice = chosen(store, message);
  const call = choice?.call;
  if (call && isOperation(call.operation)) {
    const local: Interpretation = { kind: 'call', name: call.operation, input: call.input };
    return runTurn(store, turn, propose(local, { intent: 'command', local, read: true }, ctx, request.head));
  }
  const meant = choice?.message ?? message;
  const reading = read(meant, ctx, loadWorld(store).staff);
  if (!('intent' in reading)) return runTurn(store, turn, () => answer(reading));
  if (reading.read || !translator) {
    return runTurn(store, turn, propose(reading.local, reading, ctx, request.head));
  }

  let interpretation: Interpretation;
  try {
    interpretation = await translate(translator, {
      message: meant,
      history: recentRequests(store, HISTORY),
      ctx,
      inquiry: reading.intent === 'question',
    });
  } catch (error) {
    const fallback = `Answered by the local interpreter: ${describeFailure(translator.vendor, error)}`;
    console.warn(`${translator.label}: ${error instanceof Error ? error.message : String(error)}`);
    return runTurn(
      store,
      { ...turn, handledBy: 'fallback', fallback },
      propose(reading.local, reading, ctx, request.head),
    );
  }
  return runTurn(store, { ...turn, handledBy: 'model' }, propose(interpretation, reading, ctx, request.head));
}

/**
 * The manager's Apply on a preview. It names the message, never the text: the
 * stored operation is planned again, and written only if the schedule is still
 * the one it was planned on and the plan comes out the same. Otherwise the reply
 * is a fresh preview. A proposal applies once.
 */
export function apply(store: Store, request: ApplyRequest, now = new Date()): ChatResponse {
  const shown = messageDetails(store, request.proposal)?.proposal;
  const message = shown ? `Apply: ${shown.summary}` : 'Apply';
  return runTurn(store, { message, head: request.head, handledBy: 'local', pressed: 'apply' }, (world) => {
    const proposal = messageDetails(store, request.proposal)?.proposal;
    if (!proposal || !isOperation(proposal.operation)) {
      return { kind: 'reply', ok: false, text: "There's no change to apply there." };
    }
    if (proposal.applied !== null) {
      return { kind: 'reply', ok: false, text: 'That change is already applied.' };
    }
    if (proposal.cancelled) {
      return {
        kind: 'reply',
        ok: false,
        text: 'That change was cancelled. Send it again to see it planned now.',
      };
    }
    if (waiting(store) !== request.proposal) {
      return {
        kind: 'reply',
        ok: false,
        text: 'A newer preview replaced that one, so nothing was applied. Send it again to see it planned now.',
      };
    }
    const call = { name: proposal.operation, input: proposal.input };
    const outcome = execute(call.name, call.input, world, contextFor(proposal.week, now));
    if (outcome.kind !== 'write') return outcome;
    const same =
      proposal.head === request.head &&
      JSON.stringify(plannedDiff(outcome.edit)) === JSON.stringify(proposal.diff);
    if (!same) {
      return preview(
        call,
        outcome,
        proposal.week,
        request.head,
        'The schedule changed since that preview, so nothing was applied. Planned again: ',
      );
    }
    return { ...withTrade(world, outcome), applies: request.proposal };
  });
}

function dismiss(store: Store, proposal: number): Outcome {
  const shown = messageDetails(store, proposal)?.proposal;
  if (!shown || shown.applied !== null || shown.cancelled) {
    return { kind: 'reply', ok: false, text: "There's no change waiting there." };
  }
  return {
    kind: 'reply',
    ok: true,
    text: `Cancelled: ${shown.summary}. Nothing changed.`,
    details: { cancels: proposal },
    dismisses: proposal,
  };
}

/** The manager's Cancel on a preview: nothing is written, and its Apply goes away. */
export function cancel(store: Store, request: CancelRequest): ChatResponse {
  return runTurn(
    store,
    { message: 'Cancel', head: headChange(store), handledBy: 'local', pressed: 'cancel' },
    () => dismiss(store, request.proposal),
  );
}
