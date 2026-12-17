import type { ChatResponse, Details, HandledBy, Proposal } from '../domain/api';
import { formatDay, formatShift } from '../domain/dates';
import type { Edit, IsoDate, World } from '../domain/model';
import type { Store } from './db';
import { applyDiff, applyEdit, firstSettled, invertDiff, isEmptyEdit } from './diff';
import * as repo from './repo';

/** What a message comes to once it's been understood and planned against the current schedule. */
export type Outcome =
  | {
      kind: 'reply';
      ok: boolean;
      text: string;
      details?: Details;
      /** The message whose proposal the manager set aside; it's marked cancelled in the same transaction. */
      dismisses?: number;
    }
  | {
      kind: 'write';
      /** What it did, for the reply once written and for Undo. */
      summary: string;
      /** What it would do, for the preview. */
      does: string;
      edit: Edit;
      text: string;
      /** Everything else the reply says, kept apart so a preview can show it under its Apply. */
      notes: string[];
      details?: Details;
      /** The message whose proposal this write applies; it's marked applied in the same transaction. */
      applies?: number;
    }
  /** Undo leaves what was worked as worked: days before `today`, and today's shifts over by `hour`. */
  | { kind: 'undo'; today: IsoDate; hour: number };

export type Reply = Extract<Outcome, { kind: 'reply' }>;
export const reply = (text: string, ok = true, details?: Details): Reply => ({
  kind: 'reply',
  ok,
  text,
  ...(details && { details }),
});

export interface TurnInput {
  message: string;
  /** The newest change the sender had seen. */
  head: number;
  handledBy: HandledBy;
  /** Set when the model failed and the local interpreter answered; shown on the reply. */
  fallback?: string;
  /** Set when the manager pressed a button rather than typing. */
  pressed?: 'apply' | 'cancel';
  /** Set when the message is one the app drafted, sent unchanged. */
  drafted?: boolean;
}

export const STALE_REPLY =
  "The schedule changed in another tab. I've loaded the latest; send again if it still applies.";

/**
 * The only code that writes the schedule. One message is one transaction: it checks
 * the sender saw the latest change, plans against the rows as they are now, writes
 * the edit, logs it as one undoable change and records both sides of the exchange.
 * Anything that throws leaves no trace.
 */
export function runTurn(store: Store, input: TurnInput, decide: (world: World) => Outcome): ChatResponse {
  return store.transaction(() => {
    const userId = repo.insertMessage(store, {
      role: 'user',
      text: input.message,
      handledBy: null,
      changeId: null,
      details: {
        ...(input.pressed && { pressed: input.pressed }),
        ...(input.drafted && { drafted: true as const }),
      },
    });
    const say = (text: string, changeId: number | null = null, details: Details = {}) =>
      repo.insertMessage(store, {
        role: 'assistant',
        text,
        handledBy: input.handledBy,
        changeId,
        details: input.fallback ? { ...details, fallback: input.fallback } : details,
      });

    let ok = true;
    if (input.head !== repo.headChange(store)) {
      ok = false;
      say(STALE_REPLY);
    } else {
      const outcome = decide(repo.loadWorld(store));
      if (outcome.kind === 'reply') {
        ok = outcome.ok;
        say(outcome.text, null, outcome.details);
        if (outcome.dismisses !== undefined) markProposal(store, outcome.dismisses, { cancelled: true });
      } else if (outcome.kind === 'write') {
        const change = isEmptyEdit(outcome.edit)
          ? null
          : repo.insertChange(store, {
              kind: 'edit',
              summary: outcome.summary,
              diff: applyEdit(store, outcome.edit),
              reverts: null,
            });
        say(outcome.text, change?.id ?? null, outcome.details);
        if (outcome.applies !== undefined && change)
          markProposal(store, outcome.applies, { applied: change.id });
      } else {
        ok = undo(store, outcome, say);
      }
    }
    return { ok, messages: repo.listMessages(store, userId - 1), head: repo.headChange(store) };
  });
}

function markProposal(
  store: Store,
  messageId: number,
  mark: Partial<Pick<Proposal, 'applied' | 'cancelled'>>,
): void {
  const details = repo.messageDetails(store, messageId);
  if (!details?.proposal) throw new Error(`Message ${messageId} has no proposal`);
  repo.saveDetails(store, messageId, { ...details, proposal: { ...details.proposal, ...mark } });
}

function undo(
  store: Store,
  now: { today: IsoDate; hour: number },
  say: (text: string, changeId: number | null, details?: Details) => void,
): boolean {
  const target = repo.undoTarget(store);
  if (!target) {
    say("There's nothing to undo.", null);
    return false;
  }
  const worked = firstSettled(now, target.diff);
  if (worked) {
    say(
      worked.shift
        ? `"${target.summary}" changed ${formatShift(worked.date, worked.shift)}, which has ended, so it stays.`
        : `"${target.summary}" changed ${formatDay(worked.date)}, which is past, so it stays.`,
      null,
    );
    return false;
  }
  const diff = invertDiff(target.diff);
  applyDiff(store, diff);
  const change = repo.insertChange(store, {
    kind: 'undo',
    summary: `Undid: ${target.summary}`,
    diff,
    reverts: target.id,
  });
  say(`${change.summary}.`, change.id);
  return true;
}
