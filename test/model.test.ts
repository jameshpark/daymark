import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APICallError } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { apply, cancel, respond } from '../src/server/chat';
import { createTranslator, type Translator } from '../src/server/chat/model';
import { chatConfig } from '../src/server/config';
import { Store } from '../src/server/db';
import { OPERATIONS } from '../src/server/operations';
import { headChange, loadWorld, undoTarget } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { STALE_REPLY } from '../src/server/turn';
import { MON } from './fixtures';
import { sendAndApply } from './session';

// The model path with a scripted model: what it is sent, and what the server does with what comes back.

const NOW = new Date(2026, 11, 16, 9);
const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

type Content = Awaited<ReturnType<MockLanguageModelV3['doGenerate']>>['content'][number];

const call = (toolName: string, input: object): Content => ({
  type: 'tool-call',
  toolCallId: `call-${toolName}`,
  toolName,
  input: JSON.stringify(input),
});
const text = (value: string): Content => ({ type: 'text', text: value });

type CallOptions = Parameters<MockLanguageModelV3['doGenerate']>[0];

/** A model that answers each call with the next scripted content, which may read what it was sent. */
function scripted(...turns: (Content[] | ((options: CallOptions) => Promise<Content[]>))[]) {
  const model = new MockLanguageModelV3({
    doGenerate: async (options) => {
      const next = turns.shift();
      const content = typeof next === 'function' ? await next(options) : (next ?? []);
      return { content, finishReason: { unified: 'stop', raw: undefined }, usage: USAGE, warnings: [] };
    },
  });
  const translator: Translator = { label: 'Claude · test', vendor: 'Anthropic', model };
  return { translator, calls: model.doGenerateCalls };
}

async function demo(translator: Translator) {
  const { store } = await Store.open(null);
  seed(store, MON);
  const last = (response: { messages: { text: string }[] }) => response.messages.at(-1);
  const send = async (message: string, via: Translator | null = translator, drafted = false) => {
    const request = { message, head: headChange(store), week: MON, ...(drafted && { drafted }) };
    const response = await respond(store, via, request, NOW);
    const reply = response.messages.at(-1);
    return { ...response, reply: reply?.text ?? '', last: reply };
  };
  const applyTo = (proposal: number) => {
    const response = apply(store, { proposal, head: headChange(store), week: MON }, NOW);
    const reply = response.messages.at(-1);
    return { ...response, reply: reply?.text ?? '', last: reply };
  };
  /** Sends and applies whatever it proposes. */
  const act = async (message: string, via: Translator | null = translator) => {
    const response = await sendAndApply(store, via, { message, head: headChange(store), week: MON }, NOW);
    const reply = response.messages.at(-1);
    return { ...response, reply: reply?.text ?? '', last: reply };
  };
  return { store, send, applyTo, act, last, world: () => loadWorld(store) };
}

test("a model's change is only a preview: nothing moves until Apply, which writes exactly what it showed", async () => {
  const { translator } = scripted([
    text('Done! Bob is covering for Priya.'),
    call('callout', { staff: 'Priya', start: '2026-12-18', kind: 'sick' }),
  ]);
  const { store, send, applyTo, world } = await demo(translator);
  const before = world();

  const preview = await send('Priya is under the weather Friday');
  assert.equal(preview.reply, 'Priya Rao out sick Fri Dec 18');
  assert.equal(preview.last?.handledBy, 'model');
  assert.equal(preview.last?.change, null);
  const proposal = preview.last?.details.proposal;
  assert.ok(proposal && preview.last);
  assert.deepEqual(
    proposal.diff.absencesAdded.map((a) => [a.staffId, a.start, a.end, a.kind]),
    [['priya-rao', '2026-12-18', '2026-12-18', 'sick']],
  );
  assert.deepEqual(world(), before);
  assert.equal(headChange(store), 0);
  assert.equal(undoTarget(store), null);

  const applied = applyTo(preview.last.id);
  assert.equal(applied.ok, true);
  assert.match(applied.reply, /^Priya Rao out sick Fri Dec 18\./);
  const diff = applied.last?.change?.diff;
  const ids = (rows: { id: number }[]) => rows.map(({ id: _, ...rest }) => rest);
  assert.ok(diff);
  assert.deepEqual(ids(diff.added), ids(proposal.diff.added));
  assert.deepEqual(diff.removed, proposal.diff.removed);
  assert.deepEqual(ids(diff.absencesAdded), ids(proposal.diff.absencesAdded));
  assert.equal(undoTarget(store)?.id, headChange(store));

  const again = applyTo(preview.last.id);
  assert.equal(again.reply, 'That change is already applied.');
  assert.equal(headChange(store), 1);
});

test('a preview applied after the schedule moved is planned again and shown, not written', async () => {
  const { translator } = scripted([call('fill', { start: '2026-12-17', end: '2026-12-18' })]);
  const { store, send, applyTo, act, world } = await demo(translator);

  await act('Fill Friday', null);
  const preview = await send('Sort out Thursday and Friday for me');
  assert.equal(preview.reply, 'Fills 1 shift');
  await send('Undo', null);
  const afterUndo = world();

  const stale = applyTo(preview.last?.id ?? 0);
  assert.equal(stale.ok, true);
  assert.match(
    stale.reply,
    /^The schedule changed since that preview, so nothing was applied\. Planned again: Fills 2 shifts$/,
  );
  assert.deepEqual(world(), afterUndo);
  assert.equal(headChange(store), 2);

  const fresh = stale.last;
  assert.ok(fresh?.details.proposal);
  // The fresh preview replaced the stale one, which can no longer be applied.
  assert.match(applyTo(preview.last?.id ?? 0).reply, /^A newer preview replaced that one/);
  assert.equal(applyTo(fresh.id).ok, true);
  assert.equal(headChange(store), 3);
});

test('with a model, every typed message goes to it, even one the grammar reads whole', async () => {
  const { translator, calls } = scripted(
    [call('fill', { start: '2026-12-17' })],
    [call('who_is_working', { dates: ['2026-12-19'] })],
  );
  const { send } = await demo(translator);
  const fill = await send('Fill Thursday');
  assert.equal(fill.last?.handledBy, 'model');
  assert.equal(fill.last?.details.proposal?.operation, 'fill');
  assert.equal((await send("Who's working Saturday?")).last?.handledBy, 'model');
  assert.equal(calls.length, 2);
});

test("a button's own command is read by the grammar, never sent to the model", async () => {
  const { translator, calls } = scripted(
    [call('ask_staff', { staff: 'Jordan Park', date: '2026-12-17', shift: 'day', role: 'CNA' })],
    [call('fill', { start: '2026-12-17' })],
  );
  const { store, send } = await demo(translator);
  const draft = await send('see if Jordan can do Thursday day');
  assert.equal(draft.last?.handledBy, 'model');
  assert.equal(calls.length, 1);

  // "Mark as asked" carries its typed call: sending its draft unchanged runs exactly that.
  const mark = draft.last?.details.choices?.find((c) => c.call?.operation === 'asked');
  assert.ok(mark);
  const marked = await send(mark.message, translator, true);
  assert.equal(marked.last?.handledBy, 'local');
  assert.equal(marked.last?.details.proposal?.operation, 'asked');

  // The same words go to the model when the manager types them, and to the grammar when the app wrote them
  // with no call (a gap's fix, an example), which it marks.
  assert.equal((await send('Fill Thursday')).last?.handledBy, 'model');
  assert.equal(calls.length, 2);
  const fix = (
    await respond(
      store,
      translator,
      { message: 'Fill Thursday', head: headChange(store), week: MON, drafted: true },
      NOW,
    )
  ).messages.at(-1);
  assert.equal(fix?.handledBy, 'local');
  assert.equal(fix?.details.proposal?.operation, 'fill');
  assert.equal(calls.length, 2);
});

test('a choice the model wrote goes back to the model, sent as offered or typed', async () => {
  const which = call('ask', {
    question: 'Which Saturday?',
    choices: ['Maria is out Sat Dec 19', 'Maria is out Sat Dec 26'],
  });
  const out = [call('callout', { staff: 'Maria Garcia', start: '2026-12-26', kind: 'unavailable' })];
  const { translator, calls } = scripted([which], out, [which], out);
  const { store, send } = await demo(translator);
  await send('Maria is out next Saturday');
  const drafted = (
    await respond(
      store,
      translator,
      { message: 'Maria is out Sat Dec 26', head: headChange(store), week: MON, drafted: true },
      NOW,
    )
  ).messages.at(-1);
  assert.equal(drafted?.handledBy, 'model');
  await send('Maria is out next Saturday');
  const typed = await send('Maria is out Sat Dec 26');
  assert.equal(typed.last?.handledBy, 'model');
  assert.equal(calls.length, 4);
  assert.match(JSON.stringify(calls[1]?.prompt), /New message:\\nMaria is out Sat Dec 26"/);
});

test('Apply, Cancel and Undo never reach the model', async () => {
  const fill = [call('fill', { start: '2026-12-17' })];
  const { translator, calls } = scripted(fill, fill, fill);
  const { store, send, applyTo, world } = await demo(translator);
  const before = world();

  const first = await send('Fill Thursday');
  assert.equal(first.last?.handledBy, 'model');
  assert.match((await send('never mind')).reply, /^Cancelled: /);
  const second = await send('Fill Thursday');
  assert.equal(applyTo(second.last?.id ?? 0).last?.change?.kind, 'edit');
  assert.match((await send('Undo')).reply, /^Undid: /);
  const third = await send('Fill Thursday');
  assert.match(cancel(store, { proposal: third.last?.id ?? 0 }).messages.at(-1)?.text ?? '', /^Cancelled: /);

  assert.equal(calls.length, 3);
  assert.deepEqual(world(), before);
});

test('the model sees the team, the week on screen, open asks by id and the waiting preview, and a yes resolves through the id', async () => {
  const { translator, calls } = scripted(async (options) => {
    const system = options.prompt
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    const id = /offer (\d+): Jordan Park asked about Thu Dec 17 day CNA/.exec(system)?.[1];
    return [call('agreed', { staff: 'Jordan Park', offer: Number(id) })];
  });
  const { send, act, applyTo } = await demo(translator);
  // Two asks out for the same post, so only the id says which one Jordan answered.
  await act('I asked Rose Baker about Thu Dec 17 day CNA', null);
  await act('I asked Jordan Park about Thu Dec 17 day CNA', null);
  const waiting = await send('Fill Friday', null);
  assert.ok(waiting.last?.details.proposal);

  const yes = await send("Jordan's good for it");
  const [first] = calls;
  assert.ok(first);
  const [stable, turn] = first.prompt.filter((m) => m.role === 'system');
  // The rules and the team are the cached prefix; the turn's own state comes after it.
  assert.deepEqual(stable?.providerOptions, { anthropic: { cacheControl: { type: 'ephemeral' } } });
  assert.match(String(stable?.content), /^- Jordan Park: CNA; Part-time, 24h a week$/m);
  assert.match(String(stable?.content), /^- Maria Garcia: CNA, memory care; Full-time, 40h a week$/m);
  assert.doesNotMatch(String(stable?.content), /Dec 16/);
  assert.match(String(turn?.content), /^Today is Wed Dec 16 \(2026-12-16\)/);
  assert.match(
    String(turn?.content),
    /^Thu Dec 17 \(2026-12-17\): day RN needs 1: Grace Lee \| .*day CNA needs 2 \(1 memory care\): Maria Garcia; 1 open/m,
  );
  assert.match(
    String(turn?.content),
    /offer \d+: Rose Baker asked about Thu Dec 17 day CNA; offer \d+: Jordan Park asked/,
  );
  assert.match(
    String(turn?.content),
    /Waiting for Apply: "Filled 1 of 1 open shift, Fri Dec 18" \(fill \{"start":"2026-12-18"\}\)/,
  );
  assert.deepEqual(
    (first.tools ?? []).map((t) => t.name),
    Object.keys(OPERATIONS),
  );

  const proposal = yes.last?.details.proposal;
  assert.deepEqual(
    proposal?.diff.offers.map((o) => `${o.staffId} ${o.before}->${o.after}`),
    ['jordan-park asked->agreed'],
  );
  assert.deepEqual(
    proposal?.diff.added.map((a) => `${a.staffId} ${a.date} ${a.shift}`),
    ['jordan-park 2026-12-17 day'],
  );
  assert.equal(applyTo(yes.last?.id ?? 0).ok, true);
});

test('the model asks through the ask operation, and its own text never reaches the manager', async () => {
  const { translator } = scripted(
    [call('ask', { question: 'Which Saturday, Dec 19 or Dec 26?', choices: ['Maria is out Sat Dec 19'] })],
    [text('Done! Friday is now fully covered.')],
    [
      call('fill', { start: MON, end: '2026-12-20' }),
      call('swap', { first: 'Jordan', second: 'Priya', date: '2026-12-15' }),
    ],
  );
  const { store, send } = await demo(translator);

  const question = await send('Maria is out the Saturday after this');
  assert.equal(question.reply, 'No change made. Which Saturday, Dec 19 or Dec 26?');
  assert.deepEqual(question.last?.details.choices, [
    { label: 'Maria is out Sat Dec 19', message: 'Maria is out Sat Dec 19', model: true },
  ]);
  assert.equal(question.ok, false);

  const claim = await send('Could you sort out Friday');
  assert.match(claim.reply, /^No change made\. I didn't catch that\./);
  assert.doesNotMatch(claim.reply, /Done/);

  const both = await send('Fill everything and swap Jordan and Priya Tuesday');
  assert.equal(both.reply, "No change made. That's more than one change. Send them one at a time.");
  assert.equal(headChange(store), 0);
});

test('a model that fails hands that turn to the grammar, and the reply says so once', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const failing: Translator = {
    label: 'Claude · test',
    vendor: 'Anthropic',
    model: new MockLanguageModelV3({
      doGenerate: () => {
        throw new APICallError({
          message: 'Too many requests',
          url: 'https://api.anthropic.com/v1/messages',
          requestBodyValues: {},
          statusCode: 429,
          isRetryable: false,
        });
      },
    }),
  };
  const { store, send } = await demo(failing);

  const response = await send('Fill Thursday');
  assert.equal(response.reply, 'Fills 1 shift');
  assert.equal(response.last?.details.proposal?.operation, 'fill');
  assert.equal(response.last?.handledBy, 'fallback');
  assert.equal(
    response.last?.details.fallback,
    "Read locally: the model didn't answer (Anthropic returned 429).",
  );
  assert.doesNotMatch(response.reply, /model/);
  assert.equal(headChange(store), 0);
});

test('a slow model answer that arrives after another change is refused as stale', async () => {
  let release = () => {};
  const { translator } = scripted(
    () =>
      new Promise((resolve) => {
        release = () => resolve([call('swap', { first: 'Jordan', second: 'Priya', date: '2026-12-15' })]);
      }),
  );
  const { store, send, act, world } = await demo(translator);

  const slow = send('Jordan and Priya want to trade Tuesday');
  await new Promise((resolve) => setImmediate(resolve));
  await act('Fill all open shifts', null);
  const afterFill = world();
  release();

  assert.equal((await slow).reply, STALE_REPLY);
  assert.deepEqual(world(), afterFill);
  assert.equal(headChange(store), 1);
});

test('configuration picks the provider, and only OpenAI-compatible servers get Chat Completions', () => {
  assert.deepEqual(chatConfig({}), { kind: 'local', reason: 'no API key' });
  assert.deepEqual(chatConfig({ CHAT_MODE: 'local', ANTHROPIC_API_KEY: 'k' }), {
    kind: 'local',
    reason: 'CHAT_MODE=local',
  });
  assert.deepEqual(chatConfig({ CHAT_MODE: 'openai', ANTHROPIC_API_KEY: 'k' }), {
    kind: 'local',
    reason: 'OPENAI_API_KEY not set',
  });

  const claude = chatConfig({ ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k' });
  assert.equal(claude.kind === 'model' && createTranslator(claude).label, 'Claude · claude-opus-5-5');

  const openai = chatConfig({ OPENAI_API_KEY: 'k', OPENAI_MODEL: 'gpt-5.4-mini' });
  const compatible = chatConfig({ OPENAI_API_KEY: 'k', OPENAI_BASE_URL: 'http://127.0.0.1:11434/v1' });
  assert.ok(openai.kind === 'model' && compatible.kind === 'model');
  const provider = (t: Translator) => (typeof t.model === 'string' ? t.model : t.model.provider);
  assert.equal(provider(createTranslator(openai)), 'openai.responses');
  assert.equal(provider(createTranslator(compatible)), 'openai.chat');
});

test('a model call that contradicts the words is refused: no fill for "don\'t fill", no leave for a question, which gets the typed answer', async () => {
  const { translator } = scripted(
    [call('fill', { start: '2026-12-17' })],
    [call('fill', { start: '2026-12-14', end: '2026-12-20' })],
    [call('callout', { staff: 'Maria Garcia', start: '2026-12-26', kind: 'sick' })],
    [call('callout', { staff: 'Maria Garcia', start: '2026-12-19', kind: 'sick' })],
    [call('callout', { staff: 'Kevin Tran', start: '2026-12-18', kind: 'sick', shift: 'night' })],
  );
  const { store, send } = await demo(translator);
  const head = headChange(store);
  for (const [message, answer] of [
    ["Don't fill Thursday", "OK, I won't change anything."],
    ['Can you please not fill the open shifts yet?', "OK, I won't change anything."],
    ['Is Maria out next Saturday?', 'Do you mean Sat Dec 19 or Sat Dec 26?'],
    [
      'Maria is out sick on Saturday?',
      "That reads like a question, so I haven't changed anything. To make the change, send it as a statement.",
    ],
  ] as const) {
    const sent = await send(message);
    assert.equal(sent.reply, answer, message);
    assert.equal(sent.last?.details.proposal, undefined, message);
  }
  assert.equal(headChange(store), head);
  // A correction that names what it isn't still reads as the change it is.
  const corrected = await send('sorry, I meant Friday night, not Thursday');
  assert.deepEqual(
    corrected.last?.details.proposal?.diff.absencesAdded.map((a) => [a.staffId, a.start, a.shift]),
    [['kevin-tran', '2026-12-18', 'night']],
  );
});

test('with a model, a call-out that asks for cover previews it, and "short Sunday, can you help?" answers what is open', async () => {
  const { translator } = scripted(
    [call('callout', { staff: 'Rose Baker', start: '2026-12-19', kind: 'sick' })],
    [call('fill', { start: '2026-12-20' })],
  );
  const { send } = await demo(translator);
  const callout = await send("Rose's sick Saturday, can you find someone?");
  assert.deepEqual(
    callout.last?.details.proposal?.diff.removed.map((a) => [a.staffId, a.date]),
    [['rose-baker', '2026-12-19']],
  );
  const short = await send("We're short on Sunday, can you help?");
  assert.equal(short.last?.details.proposal, undefined);
  assert.match(short.reply, /^1 open shift Sun Dec 20:\n• Sun Dec 20 day RN: /);
});
