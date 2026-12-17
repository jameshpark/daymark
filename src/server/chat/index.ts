import { z } from 'zod';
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
import { samePost, type Post, type World } from '../../domain/model';
import { openPosts } from '../../scheduler/coverage';
import { agencyRate, type ChatConfig } from '../config';
import type { Store } from '../db';
import { isEmptyEdit, plannedDiff } from '../diff';
import { choices, execute, isOperation, OPERATIONS, type Context, type OperationName } from '../operations';
import { headChange, listMessages, loadWorld, messageDetails, recentRequests, undoTarget } from '../repo';
import { ROLE_LABEL, SKILL_LABEL } from '../../domain/model';
import { plural } from '../../domain/text';
import { reply, runTurn, type Outcome } from '../turn';
import { allows, read, type Interpretation } from './local';
import { createTranslator, describeFailure, translate, type Translator } from './model';

const UNDO =
  /^(please )?(undo|revert|roll ?back)( (that|it|the last change|my last change|last change))?[.!]*$/i;
/**
 * Sets aside the preview waiting for Apply, whatever was asked since. It never
 * undoes: with nothing waiting it says so and points at Undo.
 */
const CANCEL =
  /^(ok,? |okay,? |please )?(cancel|never ?mind|scrap|drop|discard|forget)( (that|it|this|the change|that change|the last change|my last change|last change))?(,? please)?[.!]*$/i;

/** A bare yes or no while a preview waits answers the preview, which only its buttons settle. */
const BARE_ANSWER =
  /^(yes|yeah|yep|yup|sure|ok|okay|do it|go ahead|sounds good|looks good|no|nope|nah|don't)[.!]*$/i;

/** How many of the manager's earlier messages the model sees, for "her" and "that day". */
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

/** Who a suggested booking puts on: the replacement in a handoff, else the person named. */
const BOOKS = z.object({ staff: z.string(), replacement: z.string().optional() });

function contextFor(week: string, now: Date, store?: Store): Context {
  const today = localIsoDate(now);
  const last = store && listMessages(store).findLast((m) => m.role === 'assistant');
  const ask = last?.details.outreach;
  const next = last?.details.suggestion?.call;
  const booking = BOOKS.safeParse(next?.input);
  return {
    today,
    week: weekStartOf(week),
    from: weekStartOf(today),
    hour: now.getHours() + now.getMinutes() / 60,
    rate: agencyRate(process.env),
    opened: store ? openedByLast(store) : [],
    drafted: ask ? { staff: ask.to, post: ask.post } : null,
    suggested:
      next && booking.success ? { staff: booking.data.replacement ?? booking.data.staff, call: next } : null,
  };
}

/**
 * What's open now on the shifts the newest applied change touched, each post
 * once: the posts it booked, freed, asked about or left open. Read from the
 * schedule as it stands, so a post someone took since drops out and one still
 * open stays, however many the change listed.
 */
function openedByLast(store: Store): Post[] {
  const last = listMessages(store).findLast((m) => m.change);
  if (!last?.change) return [];
  const { diff } = last.change;
  const posts = [
    ...diff.added,
    ...diff.removed,
    ...diff.offers.map((o) => o.post),
    ...(last.details.gaps ?? []),
  ];
  // A rule change touches its shift's posts whatever their certification.
  const shifts = diff.overrides;
  const dates = [...new Set([...posts, ...shifts].map((p) => p.date))];
  const open = openPosts(loadWorld(store), dates).filter(
    (p) =>
      posts.some((q) => samePost(q, p)) ||
      shifts.some((q) => q.date === p.date && q.shift === p.shift && q.role === p.role),
  );
  return open.filter((p, i) => open.findIndex((q) => samePost(q, p)) === i);
}

const answer = (interpretation: Extract<Interpretation, { kind: 'reply' }>): Outcome =>
  reply(interpretation.text, false, choices(interpretation.choices ?? []));

/** A reading run against the schedule: a reply as it is, a call executed. */
function decide(interpretation: Interpretation, ctx: Context) {
  return (world: World): Outcome =>
    interpretation.kind === 'reply'
      ? answer(interpretation)
      : execute(interpretation.name, interpretation.input, world, ctx);
}

/**
 * The preview's first line, the one the manager decides on: what it does, then
 * what it leaves for them. "Fills 2 shifts · 1 RN still open · 3 people to ask · 1 possible move".
 */
function headline(outcome: Write): string {
  const { gaps = [], fixes = [], open } = outcome.details ?? {};
  const still = gaps.reduce((n, g) => n + g.count, 0);
  const [first] = gaps;
  const alike = first && gaps.every((g) => g.role === first.role && g.skill === first.skill);
  const post = alike
    ? `${first.skill ? `${SKILL_LABEL[first.skill]} ` : ''}${ROLE_LABEL[first.role]}`
    : 'post';
  const asks = fixes.filter((f) => f.kind === 'ask').length;
  const moves = fixes.filter((f) => f.kind === 'move').length;
  // Counted on the days it touches, as they'd be once it's made: what it opens, and what's open there in all.
  const total = (shown: number) => (open && open.total > shown ? `, ${open.total} open in total` : '');
  const counts =
    open && open.newly > 0
      ? `${plural(open.newly, open.label)} newly open${total(open.newly)}`
      : still
        ? `${plural(still, post)} still open${total(still)}`
        : open?.total && `${plural(open.total, open.label)} still open ${open.on}`;
  return [
    outcome.does,
    counts,
    asks && `${plural(asks, 'person', 'people')} to ask`,
    moves && plural(moves, 'possible move'),
    fixes.some((f) => f.kind === 'outside') && 'needs outside cover',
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
  if (isEmptyEdit(outcome.edit)) return reply(outcome.text, false, outcome.details);
  // A preview's action is its Apply; anything it suggests waits for the change to be written.
  const details = { ...outcome.details };
  delete details.suggestion;
  return reply(`${lead}${headline(outcome)}`, true, {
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
  });
}

/** What was read, planned against the schedule as the turn commits. Reads answer; a change comes back as a preview. */
function propose(interpretation: Interpretation, ctx: Context, head: number) {
  return (world: World): Outcome => {
    const outcome = decide(interpretation, ctx)(world);
    if (outcome.kind !== 'write' || interpretation.kind !== 'call') return outcome;
    return preview(interpretation, outcome, ctx.week, head);
  };
}

const waiting = (store: Store) => pendingProposal(listMessages(store))?.id ?? null;

const bare = (text: string) =>
  text
    .toLowerCase()
    .replace(/[.!?]+$/, '')
    .trim();

/**
 * The last reply's choice a message is. A button's draft sent unchanged is that
 * choice, call and all, so it means exactly the post or ask it was made for.
 * Typed words only stand for a choice when they answer the reply's question
 * ("night" after "Which shift?"), and then only for its words, which are read
 * again: what the manager types never carries a button's ask id.
 */
function chosen(store: Store, message: string, clicked: boolean): Choice | null {
  const last = listMessages(store).at(-1);
  if (last?.role !== 'assistant') return null;
  const all = last.details.choices ?? [];
  if (clicked) return all.find((c) => bare(c.message) === bare(message)) ?? null;
  // "Nina said no?" asks about the answer a button would record.
  if (!last.text.includes('?') || /\?\s*$/.test(message)) return null;
  const typed = all.find((c) => bare(c.label) === bare(message) || bare(c.message) === bare(message));
  return typed
    ? { label: typed.label, message: typed.message, ...(typed.model && { model: typed.model }) }
    : null;
}

function nothingToCancel(store: Store): Outcome {
  const target = undoTarget(store);
  return reply(
    target
      ? `No preview is waiting, so there's nothing to cancel. Applied changes stay until you undo them: Undo takes back "${target.summary}".`
      : "No preview is waiting, so there's nothing to cancel.",
    false,
  );
}

/** The grammar's reading of a message: its answer or question back, or its call planned into a preview. A question or a stop reads only as an answer. */
function readLocally(message: string, ctx: Context, head: number) {
  return (world: World): Outcome => {
    const reading = read(message, ctx, world.staff);
    return propose('intent' in reading ? reading.local : reading, ctx, head)(world);
  };
}

/**
 * One chat message in, one committed turn out, and never a change to the
 * schedule: a change comes back as a preview, and only Apply writes it. Undo is
 * the one message that writes, and "cancel" sets a waiting preview aside. With
 * a model, it reads every typed message, with the team and the week on screen,
 * into one typed operation. The grammar reads what the app wrote itself (a
 * choice, a button's draft) and everything when there's no model, and it stands
 * in for one turn when the model fails, saying so on the reply. The model call
 * happens before the turn opens, so a slow answer meets the head check like any
 * other stale tab.
 */
export async function respond(
  store: Store,
  translator: Translator | null,
  request: ChatRequest,
  now = new Date(),
): Promise<ChatResponse> {
  const ctx = contextFor(request.week, now, store);
  const message = request.message.trim();
  const turn = { message, head: request.head, handledBy: 'local' as const, drafted: !!request.drafted };

  if (message.length > MAX_MESSAGE) {
    const text = `That's over ${MAX_MESSAGE} characters. Send one change at a time.`;
    return runTurn(store, turn, () => reply(text, false));
  }
  if (CANCEL.test(message)) {
    return runTurn(store, turn, () => {
      const id = waiting(store);
      return id === null ? nothingToCancel(store) : dismiss(store, id);
    });
  }
  if (UNDO.test(message))
    return runTurn(store, turn, () => ({ kind: 'undo', today: ctx.today, hour: ctx.hour }));
  if (BARE_ANSWER.test(message) && waiting(store) !== null) {
    const text = 'The preview above is still waiting. Apply writes it; Cancel sets it aside.';
    return runTurn(store, turn, () => reply(text, false));
  }

  const choice = chosen(store, message, !!request.drafted);
  const call = choice?.call;
  if (call && isOperation(call.operation)) {
    const local: Interpretation = { kind: 'call', name: call.operation, input: call.input };
    return runTurn(store, turn, propose(local, ctx, request.head));
  }
  const meant = choice?.message ?? message;
  // The grammar reads what the app wrote itself; a choice the model wrote goes back to the model.
  if (!translator || ((choice || request.drafted) && !choice?.model))
    return runTurn(store, turn, readLocally(meant, ctx, request.head));

  const messages = listMessages(store);
  const world = loadWorld(store);
  let interpretation: Interpretation;
  try {
    interpretation = await translate(translator, {
      message: meant,
      history: recentRequests(store, HISTORY),
      ctx,
      world,
      pending: pendingProposal(messages)?.proposal ?? null,
      lastReply: messages.findLast((m) => m.role === 'assistant')?.text ?? null,
    });
  } catch (error) {
    console.warn(`${translator.label}: ${error instanceof Error ? error.message : String(error)}`);
    const fallback = describeFailure(translator.vendor, error);
    return runTurn(
      store,
      { ...turn, handledBy: 'fallback', fallback },
      readLocally(meant, ctx, request.head),
    );
  }
  // A question or a stop never comes to a change: when the model reads one as a change, the grammar answers it.
  const writes = interpretation.kind === 'call' && !OPERATIONS[interpretation.name].readOnly;
  const answered =
    writes && allows(meant, ctx, world.staff) !== 'command'
      ? readLocally(meant, ctx, request.head)
      : propose(interpretation, ctx, request.head);
  return runTurn(store, { ...turn, handledBy: 'model' }, answered);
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
    if (!proposal || !isOperation(proposal.operation))
      return reply("There's no change to apply there.", false);
    if (proposal.applied !== null) return reply('That change is already applied.', false);
    if (proposal.cancelled)
      return reply('That change was cancelled. Send it again to see it planned now.', false);
    if (waiting(store) !== request.proposal) {
      return reply(
        'A newer preview replaced that one, so nothing was applied. Send it again to see it planned now.',
        false,
      );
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
    return { ...outcome, applies: request.proposal };
  });
}

function dismiss(store: Store, proposal: number): Outcome {
  const shown = messageDetails(store, proposal)?.proposal;
  if (!shown || shown.applied !== null || shown.cancelled) {
    return reply("There's no change waiting there.", false);
  }
  return {
    ...reply(`Cancelled: ${shown.summary}. Nothing changed.`, true, { cancels: proposal }),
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
