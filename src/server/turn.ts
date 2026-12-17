import type { ChatResponse, Details, HandledBy } from '../domain/api';
import { formatWeek, weekStartOf } from '../domain/dates';
import type { Edit, IsoDate, OfferDraft, OfferStatus, World } from '../domain/model';
import type { Store } from './db';
import { applyDiff, applyEdit, earliestDate, invertDiff, isEmptyEdit } from './diff';
import * as repo from './repo';

/** An ask the manager made, or the answer to one, recorded with the turn that learned it. */
export type OfferWrite = { ask: OfferDraft } | { id: number; status: OfferStatus };

/** What a message comes to once it's been understood and planned against the current schedule. */
export type Outcome =
  | {
      kind: 'reply';
      ok: boolean;
      text: string;
      details?: Details;
      /** The message whose proposal the manager set aside; it's marked cancelled in the same transaction. */
      dismisses?: number;
      offers?: OfferWrite[];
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
      /** Written with the edit, so a yes is recorded only once its booking is. */
      offers?: OfferWrite[];
    }
  /** `from` is the first editable date; undo leaves closed weeks as worked. */
  | { kind: 'undo'; from: IsoDate };

export interface TurnInput {
  message: string;
  /** The newest change the sender had seen. */
  head: number;
  handledBy: HandledBy;
  /** Set when the model failed and the local interpreter answered; shown on the reply. */
  fallback?: string;
  /** Set when the manager pressed a button rather than typing. */
  pressed?: 'apply' | 'cancel';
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
      details: input.pressed ? { pressed: input.pressed } : {},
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
      if (outcome.kind !== 'undo') saveOffers(store, outcome.offers ?? []);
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
        ok = undo(store, outcome.from, say);
      }
    }
    return { ok, messages: repo.listMessages(store, userId - 1), head: repo.headChange(store) };
  });
}

function saveOffers(store: Store, writes: readonly OfferWrite[]): void {
  for (const w of writes) {
    if ('ask' in w) repo.insertOffer(store, w.ask);
    else repo.saveOfferStatus(store, w.id, w.status);
  }
}

type Proposal = NonNullable<Details['proposal']>;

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
  from: IsoDate,
  say: (text: string, changeId: number | null, details?: Details) => void,
): boolean {
  const target = repo.undoTarget(store);
  if (!target) {
    say("There's nothing to undo.", null);
    return false;
  }
  const earliest = earliestDate(target.diff);
  if (earliest && earliest < from) {
    say(
      `"${target.summary}" changed ${formatWeek(weekStartOf(earliest))}, which is closed, so it stays.`,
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
  // A week back to empty was a draft until that fill: the people taken off it were never told.
  const booked = new Set(repo.loadWorld(store).assignments.map((a) => weekStartOf(a.date)));
  const unannounced = [...new Set(diff.removed.map((a) => weekStartOf(a.date)))].filter(
    (w) => !booked.has(w),
  );
  say(`${change.summary}.`, change.id, unannounced.length ? { unannounced } : {});
  return true;
}
