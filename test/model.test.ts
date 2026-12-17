import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APICallError } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { apply, respond } from '../src/server/chat';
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

/** A model that answers each call with the next scripted content. */
function scripted(...turns: (Content[] | (() => Promise<Content[]>))[]) {
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      const next = turns.shift();
      const content = typeof next === 'function' ? await next() : (next ?? []);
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
  const send = async (message: string, via: Translator | null = translator) => {
    const response = await respond(store, via, { message, head: headChange(store), week: MON }, NOW);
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
    text('Done! Bob is covering for Maria.'),
    call('callout', { staff: 'Maria', start: '2026-12-19', kind: 'sick' }),
  ]);
  const { store, send, applyTo, world } = await demo(translator);
  const before = world();

  const preview = await send('Maria is under the weather Saturday');
  assert.equal(preview.reply, 'Maria Garcia out sick Sat Dec 19');
  assert.equal(preview.last?.handledBy, 'model');
  assert.equal(preview.last?.change, null);
  const proposal = preview.last?.details.proposal;
  assert.ok(proposal && preview.last);
  assert.deepEqual(
    proposal.diff.absencesAdded.map((a) => [a.staffId, a.start, a.end, a.kind]),
    [['maria-garcia', '2026-12-19', '2026-12-19', 'sick']],
  );
  assert.deepEqual(world(), before);
  assert.equal(headChange(store), 0);
  assert.equal(undoTarget(store), null);

  const applied = applyTo(preview.last.id);
  assert.equal(applied.ok, true);
  assert.match(applied.reply, /^Maria Garcia out sick Sat Dec 19\./);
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

test('a command the local grammar reads in full runs without a model call', async () => {
  const { translator, calls } = scripted();
  const { send, world } = await demo(translator);
  const fill = await send('Fill all open shifts');
  assert.equal(fill.last?.handledBy, 'local');
  assert.ok(fill.last?.details.proposal);
  assert.equal((await send("Who's working Saturday?")).last?.handledBy, 'local');
  assert.equal(calls.length, 0);
  assert.ok(world().assignments.length > 0);
});

test("the grammar's own question back isn't handed to the model", async () => {
  const { translator, calls } = scripted([call('callout', { staff: 'Maria', start: '2026-12-17' })]);
  const { send } = await demo(translator);
  const asked = await send('Maria is out');
  assert.equal(asked.reply, 'Which day is Maria Garcia out? Today is Wed Dec 16.');
  assert.deepEqual(
    asked.last?.details.choices?.map((c) => c.message),
    ["Maria Garcia can't work Wed Dec 16", "Maria Garcia can't work Thu Dec 17"],
  );
  assert.equal(calls.length, 0);
});

test('the prompt has the week and vocabulary, and carries only what the manager typed', async () => {
  const { translator, calls } = scripted([call('ask', { question: 'Who do you mean?' })]);
  const { send, applyTo, world } = await demo(translator);

  const fill = await send('Fill all open shifts');
  // Apply is a button, not a message: its row names the people it booked.
  applyTo(fill.last?.id ?? 0);
  await send("Who's working Saturday?");
  await send('Put her on nights');
  const [first] = calls;
  assert.equal(calls.length, 1);
  assert.ok(first);

  const system = first.prompt.find((m) => m.role === 'system')?.content ?? '';
  assert.match(String(system), /Sat = 2026-12-19/);
  assert.match(String(system), /Roles: RN, LPN, CNA, MED_TECH/);
  // Replies name people and posts, so they never go back to the model; the roster never does either.
  // Earlier messages arrive as one labeled turn: providers merge adjacent user turns into one request.
  for (const s of world().staff) assert.doesNotMatch(JSON.stringify(first.prompt), new RegExp(s.name));
  assert.deepEqual(
    first.prompt.filter((m) => m.role !== 'system').map((m) => [m.role, JSON.stringify(m.content)]),
    [
      [
        'user',
        JSON.stringify([
          {
            type: 'text',
            text: "Earlier messages, already handled:\n- Fill all open shifts\n- Who's working Saturday?\n\nNew message:\nPut her on nights",
          },
        ]),
      ],
    ],
  );
});

test('a question is offered only read operations, and the model is never offered undo', async () => {
  const { translator, calls } = scripted(
    [call('callout', { staff: 'Maria', start: '2026-12-19' })],
    [call('undo', {})],
  );
  const { send, world } = await demo(translator);
  await send('Fill all open shifts', null);
  const before = world();

  const response = await send('Is Maria out Saturday?');
  const offered = (calls[0]?.tools ?? []).map((t) => t.name).sort();
  const reads = Object.entries(OPERATIONS)
    .filter(([, op]) => op.readOnly)
    .map(([name]) => name)
    .sort();
  assert.deepEqual(offered, reads);
  assert.equal(response.reply, "That reads like a question, so I haven't changed anything.");

  const undo = await send('Scrap what you did just now');
  assert.ok(!(calls[1]?.tools ?? []).some((t) => t.name === 'undo'));
  assert.match(undo.reply, /^No change made\. I didn't catch that\./);
  assert.deepEqual(world(), before);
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
    { label: 'Maria is out Sat Dec 19', message: 'Maria is out Sat Dec 19' },
  ]);
  assert.equal(question.ok, false);

  const claim = await send('Could you sort out Friday');
  assert.match(claim.reply, /^No change made\. I didn't catch that\./);
  assert.doesNotMatch(claim.reply, /Done/);

  const both = await send('Fill everything and swap Jordan and Priya Tuesday');
  assert.equal(both.reply, "No change made. That's more than one change. Send them one at a time.");
  assert.equal(headChange(store), 0);
});

test('a provider error falls back to the local interpreter, and the reply says why', async (t) => {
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

  const response = await send('Maria is under the weather Saturday');
  assert.match(response.reply, /^I couldn't read all of that as one change/);
  assert.equal(response.last?.handledBy, 'fallback');
  assert.equal(response.last?.details.fallback, 'Answered by the local interpreter: Anthropic returned 429');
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
