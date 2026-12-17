import type { ChatRequest, ChatResponse } from '../src/domain/api';
import { apply, respond } from '../src/server/chat';
import type { Translator } from '../src/server/chat/model';
import type { Store } from '../src/server/db';
import { headChange } from '../src/server/repo';

/**
 * A manager who agrees to every change: sends the message and, when the reply
 * is a preview, applies it. `preview` is the reply before Apply, or null when
 * there was nothing to apply.
 */
export async function sendAndApply(
  store: Store,
  translator: Translator | null,
  request: ChatRequest,
  now: Date,
): Promise<ChatResponse & { preview: ChatResponse | null }> {
  const sent = await respond(store, translator, request, now);
  const last = sent.messages.at(-1);
  const proposal = last?.details.proposal;
  if (!last || !proposal || proposal.applied !== null) return { ...sent, preview: null };
  const applied = apply(store, { proposal: last.id, head: headChange(store), week: request.week }, now);
  return { ...applied, messages: [...sent.messages, ...applied.messages], preview: sent };
}
