import {
  MAX_MESSAGE,
  type ApplyRequest,
  type ChatRequest,
  type ChatResponse,
  type ModeView,
} from '../../domain/api';
import { localIsoDate, weekStartOf } from '../../domain/dates';
import type { World } from '../../domain/model';
import type { ChatConfig } from '../config';
import type { Store } from '../db';
import { isEmptyEdit, plannedDiff } from '../diff';
import { choices, execute, isOperation, OPERATIONS, type Context, type OperationName } from '../operations';
import { lastReplyChange, loadWorld, messageDetails, recentRequests, undoTarget } from '../repo';
import { runTurn, type Outcome } from '../turn';
import { read, type Interpretation, type Reading } from './local';
import { createTranslator, describeFailure, translate, type Translator } from './model';

const UNDO =
  /^(please )?(undo|revert|roll ?back)( (that|it|the last change|my last change|last change))?[.!]*$/i;
/** Undo when the latest reply made the change still on top of the stack; otherwise "never mind". */
const CANCEL = /^(please )?cancel (that|it|the last change|my last change|last change)[.!]*$/i;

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

/** A planned write shown as a preview. Nothing is written until the manager applies this message. */
function preview(
  call: { name: OperationName; input: unknown },
  outcome: Extract<Outcome, { kind: 'write' }>,
  week: string,
  head: number,
  lead = 'Ready to apply',
): Outcome {
  if (isEmptyEdit(outcome.edit)) return { kind: 'reply', ok: false, text: outcome.text };
  return {
    kind: 'reply',
    ok: true,
    text: `${lead}: ${outcome.summary}.`,
    details: {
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

/**
 * What the model read, planned against the schedule as the turn commits. Reads
 * answer; a write only comes back as a preview to apply.
 */
function propose(interpretation: Interpretation, reading: Reading, ctx: Context, head: number) {
  return (world: World): Outcome => {
    const outcome = decide(interpretation, reading, ctx)(world);
    if (outcome.kind !== 'write' || interpretation.kind !== 'call') return outcome;
    return preview(interpretation, outcome, ctx.week, head);
  };
}

/**
 * One chat message in, one committed turn out. The local grammar reads every
 * message first: a command it reads in full runs, and so does a question it
 * can answer, with no model call. Undo, negations and, with no model, everything
 * else are decided locally too. Otherwise the model reads it, and any change it
 * picks comes back as a preview the manager applies. A model failure falls back
 * to the local interpreter and says so on the reply. The model call happens
 * before the turn opens, so a slow answer meets the head check like any other
 * stale tab.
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
  const cancelsChange =
    CANCEL.test(message) &&
    lastReplyChange(store) !== null &&
    lastReplyChange(store) === undoTarget(store)?.id;
  if (UNDO.test(message) || cancelsChange)
    return runTurn(store, turn, () => ({ kind: 'undo', from: ctx.from }));

  const reading = read(message, ctx, loadWorld(store).staff);
  if (!('intent' in reading)) return runTurn(store, turn, () => answer(reading));
  const { local } = reading;
  const complete = local.kind === 'call' && (reading.intent === 'command' || OPERATIONS[local.name].readOnly);
  if (complete || reading.intent === 'negated' || !translator) {
    return runTurn(store, turn, decide(local, reading, ctx));
  }

  let interpretation: Interpretation;
  try {
    interpretation = await translate(translator, {
      message,
      history: recentRequests(store, HISTORY),
      ctx,
      inquiry: reading.intent === 'question',
    });
  } catch (error) {
    const fallback = `Answered by the local interpreter: ${describeFailure(translator.vendor, error)}`;
    console.warn(`${translator.label}: ${error instanceof Error ? error.message : String(error)}`);
    return runTurn(store, { ...turn, handledBy: 'fallback', fallback }, decide(local, reading, ctx));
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
  return runTurn(store, { message, head: request.head, handledBy: 'local' }, (world) => {
    const proposal = messageDetails(store, request.proposal)?.proposal;
    if (!proposal || !isOperation(proposal.operation)) {
      return { kind: 'reply', ok: false, text: "There's no change to apply there." };
    }
    if (proposal.applied !== null) {
      return { kind: 'reply', ok: false, text: 'That change is already applied.' };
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
        'The schedule changed since that preview, so nothing was applied. It would now be',
      );
    }
    return { ...outcome, applies: request.proposal };
  });
}
