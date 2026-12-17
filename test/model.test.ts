import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APICallError } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { respond } from '../src/server/chat';
import { createTranslator, type Translator } from '../src/server/chat/model';
import { chatConfig } from '../src/server/config';
import { Store } from '../src/server/db';
import { OPERATIONS } from '../src/server/operations';
import { headChange, loadWorld } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { STALE_REPLY } from '../src/server/turn';
import { MON } from './fixtures';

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
  const send = async (message: string, via: Translator | null = translator) => {
    const response = await respond(store, via, { message, head: headChange(store), week: MON }, NOW);
    const reply = response.messages.at(-1);
    return { ...response, reply: reply?.text ?? '', last: reply };
  };
  return { store, send, world: () => loadWorld(store) };
}

test("a model's tool call runs the operation, and the reply is the server's summary, not the model's", async () => {
  const { translator } = scripted([
    text('Done! Bob is covering for Maria.'),
    call('callout', { staff: 'Maria', start: '2026-12-19' }),
  ]);
  const { send, world } = await demo(translator);

  const response = await send('Maria is out Saturday');
  assert.match(response.reply, /^Maria Garcia out sick Sat Dec 19\./);
  assert.doesNotMatch(response.reply, /Bob/);
  assert.equal(response.last?.handledBy, 'model');
  assert.ok(world().absences.some((a) => a.start === '2026-12-19' && a.kind === 'sick'));
});

test("the prompt has the week and vocabulary, and later turns carry only the manager's earlier messages", async () => {
  const { translator, calls } = scripted(
    [call('fill', { start: MON, end: '2026-12-20' })],
    [call('who_is_working', { start: '2026-12-19' })],
    [call('ask', { question: 'Who do you mean?' })],
  );
  const { send, world } = await demo(translator);

  await send('Fill all open shifts');
  await send("Who's working Saturday?");
  await send('Put her on nights');
  const [first, , third] = calls;
  assert.ok(first && third);

  const system = first.prompt.find((m) => m.role === 'system')?.content ?? '';
  assert.match(String(system), /Sat = 2026-12-19/);
  assert.match(String(system), /Roles: RN, LPN, CNA, MED_TECH/);
  assert.equal(third.prompt.find((m) => m.role === 'system')?.content, system);
  // Replies name people and posts, so they never go back to the model; the roster never does either.
  // Earlier messages arrive as one labeled turn: providers merge adjacent user turns into one request.
  for (const s of world().staff) assert.doesNotMatch(JSON.stringify(third.prompt), new RegExp(s.name));
  assert.deepEqual(
    third.prompt.filter((m) => m.role !== 'system').map((m) => [m.role, JSON.stringify(m.content)]),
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

test('a question is offered only read operations, and a write returned anyway changes nothing', async () => {
  const { translator, calls } = scripted([call('callout', { staff: 'Maria', start: '2026-12-19' })]);
  const { send, world } = await demo(translator);
  const before = world();

  const response = await send('Is Maria out Saturday?');
  const offered = (calls[0]?.tools ?? []).map((t) => t.name).sort();
  const reads = Object.entries(OPERATIONS)
    .filter(([, op]) => op.readOnly)
    .map(([name]) => name)
    .sort();
  assert.deepEqual(offered, reads);
  assert.equal(response.reply, "That reads like a question, so I haven't changed anything.");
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

  const claim = await send('Fill only Friday');
  assert.match(claim.reply, /^No change made\. I didn't catch that\./);
  assert.doesNotMatch(claim.reply, /Done/);

  const both = await send('Fill everything and swap Jordan and Priya Tuesday');
  assert.equal(both.reply, "No change made. That's more than one change. Send them one at a time.");
  assert.equal(headChange(store), 0);
});

test('a provider error falls back to the local interpreter, and the reply says why', async () => {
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
  const { send } = await demo(failing);

  const response = await send('Fill all open shifts');
  assert.match(response.reply, /^Filled 2 of 3 open shifts/);
  assert.equal(response.last?.handledBy, 'fallback');
  assert.equal(response.last?.details.fallback, 'Answered by the local interpreter: Anthropic returned 429');
});

test('a slow model answer that arrives after another change is refused as stale', async () => {
  let release = () => {};
  const { translator } = scripted(
    () =>
      new Promise((resolve) => {
        release = () => resolve([call('swap', { first: 'Jordan', second: 'Priya', date: '2026-12-15' })]);
      }),
  );
  const { store, send, world } = await demo(translator);

  const slow = send('Swap Jordan and Priya on Tuesday');
  await new Promise((resolve) => setImmediate(resolve));
  await send('Fill all open shifts', null);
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
