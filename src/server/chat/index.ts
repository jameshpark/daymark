import type { ChatRequest, ChatResponse, ModeView } from '../../domain/api';
import { localIsoDate, weekStartOf } from '../../domain/dates';
import type { World } from '../../domain/model';
import type { Store } from '../db';
import { execute, OPERATIONS, type Context } from '../operations';
import { runTurn, type Outcome } from '../turn';
import { isInquiry, isNegated } from './inquiry';
import { interpret, type Interpretation } from './local';

export const MAX_MESSAGE = 500;
const UNDO =
  /^(please )?(undo|revert|roll ?back)( (that|it|the last change|my last change|last change))?[.!]*$/i;

export function chatMode(): ModeView {
  return { kind: 'local', label: 'Local interpreter · no API key' };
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

/** One chat message in, one committed turn out. */
export function respond(store: Store, request: ChatRequest, now = new Date()): ChatResponse {
  const ctx = contextFor(request.week, now);
  const message = request.message.trim();
  const turn = { message, head: request.head, handledBy: 'local' as const };

  if (message.length > MAX_MESSAGE) {
    const text = `That's over ${MAX_MESSAGE} characters. Send one change at a time.`;
    return runTurn(store, turn, () => ({ kind: 'reply', ok: false, text }));
  }
  if (UNDO.test(message)) return runTurn(store, turn, () => ({ kind: 'undo' }));
  if (isNegated(message)) {
    return runTurn(store, turn, () => ({ kind: 'reply', ok: true, text: "OK, I won't change anything." }));
  }
  const inquiry = isInquiry(message);
  return runTurn(store, turn, decide(interpret(message, ctx), inquiry, ctx));
}
