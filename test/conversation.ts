import type { MessageView } from '../src/domain/api';
import { apply, cancel, respond } from '../src/server/chat';
import type { Translator } from '../src/server/chat/model';
import { Store } from '../src/server/db';
import { headChange, listMessages, loadWorld, undoTarget } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { MON } from './fixtures';

/**
 * A whole conversation on the turn path the web app uses: typed messages through
 * `respond`, and the Apply and Cancel buttons on whatever preview is waiting.
 * Each step returns the reply, so a test can hold the state after every one.
 */
export async function conversation(
  translator: Translator | null = null,
  now = new Date(2026, 11, 16, 9),
  opened?: Store,
) {
  const store = opened ?? (await Store.open(null)).store;
  if (!opened) seed(store, MON);
  let week = MON;
  const last = (messages: MessageView[]) => {
    const reply = messages.at(-1);
    if (!reply) throw new Error('No reply');
    return reply;
  };
  /** The newest preview, while it waits for Apply or Cancel. */
  const pending = () => {
    const m = listMessages(store).findLast((m) => m.details.proposal);
    const p = m?.details.proposal;
    return m && p && p.applied === null && !p.cancelled ? { id: m.id, proposal: p } : null;
  };
  return {
    store,
    /** Moves the week on screen. */
    show: (monday: string) => (week = monday),
    say: async (message: string) =>
      last((await respond(store, translator, { message, head: headChange(store), week }, now)).messages),
    /** Presses a reply's button and sends the message it drafts, as the web app does. */
    press: async (reply: MessageView, label: string) => {
      const choice = [...(reply.details.choices ?? []), ...(reply.details.fixes ?? [])].find(
        (c) => c.label === label,
      );
      if (!choice?.message) throw new Error(`No "${label}" button`);
      return last(
        (
          await respond(
            store,
            translator,
            { message: choice.message, head: headChange(store), week, drafted: true },
            now,
          )
        ).messages,
      );
    },
    /** Presses Apply on the waiting preview. */
    apply: () => {
      const waiting = pending();
      if (!waiting) throw new Error('No preview is waiting');
      return last(apply(store, { proposal: waiting.id, head: headChange(store), week }, now).messages);
    },
    /** Presses Cancel on the waiting preview. */
    cancel: () => {
      const waiting = pending();
      if (!waiting) throw new Error('No preview is waiting');
      return last(cancel(store, { proposal: waiting.id }).messages);
    },
    pending,
    head: () => headChange(store),
    undo: () => undoTarget(store)?.summary ?? null,
    world: () => loadWorld(store),
    /** "date shift role" posts a person holds, sorted. */
    shifts: (staffId: string) =>
      loadWorld(store)
        .assignments.filter((a) => a.staffId === staffId)
        .map((a) => `${a.date} ${a.shift} ${a.role}`)
        .sort(),
    holders: (date: string, shift: string, role: string) =>
      loadWorld(store)
        .assignments.filter((a) => a.date === date && a.shift === shift && a.role === role)
        .map((a) => a.staffId)
        .sort(),
  };
}
