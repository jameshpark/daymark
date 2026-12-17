import { MAX_MESSAGE, type ChatRequest, type ChatResponse, type ModeView } from '../../domain/api';
import { localIsoDate, weekStartOf } from '../../domain/dates';
import type { World } from '../../domain/model';
import type { ChatConfig } from '../config';
import type { Store } from '../db';
import { execute, OPERATIONS, type Context } from '../operations';
import { lastReplyChange, recentText, undoTarget } from '../repo';
import { runTurn, type Outcome } from '../turn';
import { isInquiry, isNegated } from './inquiry';
import { interpret, type Interpretation } from './local';
import { createTranslator, describeFailure, translate, type Translator } from './model';

const UNDO =
  /^(please )?(undo|revert|roll ?back)( (that|it|the last change|my last change|last change))?[.!]*$/i;
/** Undo when the latest reply made the change still on top of the stack; otherwise "never mind". */
const CANCEL = /^(please )?cancel (that|it|the last change|my last change|last change)[.!]*$/i;

/** Messages the model sees before the new one, for "that" and "her". */
const HISTORY = 8;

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

export function contextFor(week: string, now: Date): Context {
  const today = localIsoDate(now);
  return { today, week: weekStartOf(week), from: weekStartOf(today) };
}

/** Plans an interpretation against the schedule as it is when the turn commits. */
function decide(interpretation: Interpretation, inquiry: boolean, ctx: Context) {
  return (world: World): Outcome => {
    if (interpretation.kind === 'reply') return { kind: 'reply', ok: false, text: interpretation.text };
    if (inquiry && !OPERATIONS[interpretation.name].readOnly) {
      return { kind: 'reply', ok: false, text: "That reads like a question, so I haven't changed anything." };
    }
    return execute(interpretation.name, interpretation.input, world, ctx);
  };
}

/**
 * One chat message in, one committed turn out. Undo, refusals of the obvious and,
 * with no model, everything else are decided locally. A model failure falls back
 * to the local interpreter and says so on the reply. The model call happens before
 * the turn opens, so a slow answer meets the head check like any other stale tab.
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
  if (isNegated(message)) {
    return runTurn(store, turn, () => ({ kind: 'reply', ok: true, text: "OK, I won't change anything." }));
  }
  const inquiry = isInquiry(message);
  if (!translator) return runTurn(store, turn, decide(interpret(message, ctx), inquiry, ctx));

  const history = recentText(store, HISTORY);
  let interpretation: Interpretation;
  try {
    interpretation = await translate(translator, { message, history, ctx, inquiry });
  } catch (error) {
    const fallback = `Answered by the local interpreter: ${describeFailure(translator.vendor, error)}`;
    console.warn(`${translator.label}: ${error instanceof Error ? error.message : String(error)}`);
    return runTurn(
      store,
      { ...turn, handledBy: 'fallback', fallback },
      decide(interpret(message, ctx), inquiry, ctx),
    );
  }
  return runTurn(store, { ...turn, handledBy: 'model' }, decide(interpretation, inquiry, ctx));
}
