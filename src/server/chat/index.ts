import { MAX_MESSAGE, type ChatRequest, type ChatResponse, type ModeView } from '../../domain/api';
import { localIsoDate, weekStartOf } from '../../domain/dates';
import type { World } from '../../domain/model';
import type { ChatConfig } from '../config';
import type { Store } from '../db';
import { outsideScope } from '../guard';
import { choices, execute, OPERATIONS, type Context } from '../operations';
import { lastReplyChange, loadWorld, recentRequests, undoTarget } from '../repo';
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

/**
 * Plans an interpretation against the schedule as it is when the turn commits.
 * A question only reaches read operations, and every write has to stay inside
 * what the message named, whichever interpreter picked it.
 */
function decide(interpretation: Interpretation, reading: Reading, ctx: Context) {
  return (world: World): Outcome => {
    if (interpretation.kind === 'reply') return answer(interpretation);
    if (reading.intent !== 'command' && !OPERATIONS[interpretation.name].readOnly) {
      return { kind: 'reply', ok: false, text: "That reads like a question, so I haven't changed anything." };
    }
    const outcome = execute(interpretation.name, interpretation.input, world, ctx);
    if (outcome.kind !== 'write') return outcome;
    const problem = outsideScope(reading.scope, interpretation.name, outcome.edit, world, ctx);
    if (!problem) return outcome;
    return {
      kind: 'reply',
      ok: false,
      text: `No change made. I read that as "${outcome.summary}", but ${problem}. Send it again with just the days, shifts and people you mean.`,
    };
  };
}

/**
 * One chat message in, one committed turn out. The message is read once for
 * what it names and whether it asks for a change; undo, negations, questions
 * back and, with no model, everything else are decided locally. A model failure
 * falls back to the local interpreter and says so on the reply. The model call
 * happens before the turn opens, so a slow answer meets the head check like any
 * other stale tab.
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
  if (reading.intent === 'negated' || !translator) {
    return runTurn(store, turn, decide(reading.local, reading, ctx));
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
    return runTurn(store, { ...turn, handledBy: 'fallback', fallback }, decide(reading.local, reading, ctx));
  }
  return runTurn(store, { ...turn, handledBy: 'model' }, decide(interpretation, reading, ctx));
}
