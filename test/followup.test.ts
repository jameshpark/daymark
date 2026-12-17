import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MockLanguageModelV3 } from 'ai/test';
import type { Translator } from '../src/server/chat/model';
import { SHIFT_INFO } from '../src/domain/model';
import { inspectView } from '../src/server/views';
import { conversation } from './conversation';

// What a manager says next, read against what just happened: "her shift" is the post the newest
// change opened, a message the reader can't place offers what it could have meant, and a
// question about the rules answers from the rules.

const labels = (reply: { details: { fixes?: { label: string }[] } }) =>
  (reply.details.fixes ?? []).map((f) => f.label);

test('"who could I get for her shift" after a call-out answers for the post it opened', async () => {
  const c = await conversation();
  assert.match((await c.say('Maria is on PTO Saturday')).text, /^Maria Garcia on PTO Sat Dec 19 /);
  c.apply();
  const named = await c.say('Who can cover Saturday day CNA?');
  assert.match(named.text, /^For Sat Dec 19 day CNA · memory care: /);
  for (const message of [
    'ok so who could I get for her shift',
    'who can cover it',
    'Who else could take that shift?',
  ]) {
    const reply = await c.say(message);
    assert.equal(reply.text, named.text, message);
    assert.deepEqual(labels(reply), ['Ask Ben', 'Ask Caleb'], message);
  }
});

test('when the change opened several posts, "her shift" asks which, and each choice answers for its post', async () => {
  const c = await conversation();
  await c.say('Maria is on PTO Thursday through Sunday');
  c.apply();
  const which = await c.say('who can cover her shift?');
  assert.equal(
    which.text,
    'Which one: Thu Dec 17 day CNA · memory care or Sat Dec 19 day CNA · memory care?',
  );
  assert.equal(c.pending(), null);
  const thursday = await c.press(which, 'Thu Dec 17 day CNA · memory care');
  assert.match(thursday.text, /^For Thu Dec 17 day CNA · memory care: /);
});

test('once the change is undone nothing it opened is left, so "it" asks for the shift', async () => {
  const c = await conversation();
  await c.say('Maria is on PTO Saturday');
  c.apply();
  assert.equal((await c.say('Undo')).text, 'Undid: Maria Garcia on PTO Sat Dec 19.');
  assert.equal(
    (await c.say('who can cover it')).text,
    'Which shift do you mean? Name it, like "Who can cover Saturday day CNA?"',
  );
});

test('the model is told which post the newest change left open', async () => {
  const systems: string[] = [];
  const model = new MockLanguageModelV3({
    doGenerate: async ({ prompt }) => {
      systems.push(prompt.flatMap((m) => (m.role === 'system' ? [m.content] : [])).join('\n'));
      return {
        content: [{ type: 'text', text: 'Ben or Caleb could, if they agree.' }],
        finishReason: { unified: 'stop', raw: undefined },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 1, text: 1, reasoning: undefined },
        },
        warnings: [],
      };
    },
  });
  const translator: Translator = { label: 'Claude · test', vendor: 'Anthropic', model };
  const c = await conversation();
  await c.say('Maria is on PTO Saturday');
  c.apply();
  const asked = await conversation(translator, undefined, c.store);
  await asked.say('who could I get for her shift');
  assert.match(
    systems.at(-1) ?? '',
    /^The newest change left open: Sat Dec 19 day CNA · memory care\. In a cover question or a fill request, "it", "her shift" or "that shift" means that post\.$/m,
  );
  // Who is out and when, never the kind of leave.
  const away = /^Away this week: (.*)$/m.exec(systems.at(-1) ?? '')?.[1] ?? '';
  assert.match(away, /Maria Garcia out 2026-12-19/);
  assert.doesNotMatch(away, /pto|sick|personal|unavailable/i);
});

test('the model is told which shift is on the floor at this hour, the one "right now" reads', async () => {
  const systems: string[] = [];
  const model = new MockLanguageModelV3({
    doGenerate: async ({ prompt }) => {
      systems.push(prompt.flatMap((m) => (m.role === 'system' ? [m.content] : [])).join('\n'));
      return {
        content: [{ type: 'text', text: 'Grace, Maria, Lily and Amir.' }],
        finishReason: { unified: 'stop', raw: undefined },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 1, text: 1, reasoning: undefined },
        },
        warnings: [],
      };
    },
  });
  const translator: Translator = { label: 'Claude · test', vendor: 'Anthropic', model };
  const floor = (system: string | undefined) => /^On the floor at this hour: (.*)$/m.exec(system ?? '')?.[0];
  await (await conversation(translator)).say('Who is on shift right now?');
  assert.equal(
    floor(systems.at(-1)),
    `On the floor at this hour: Wed Dec 16 day (${SHIFT_INFO.day.hours}). "Right now", "currently" or "at the moment" means that shift: who_is_working with dates ["2026-12-16"] and shift "day".`,
  );
  await (await conversation(translator, new Date(2026, 11, 17, 2))).say("Who's working now?");
  assert.match(
    floor(systems.at(-1)) ?? '',
    /^On the floor at this hour: Wed Dec 16 night .*dates \["2026-12-16"\] and shift "night"\.$/,
  );
});

test('a message the reader cannot place changes nothing and offers what it could have meant', async () => {
  const c = await conversation();
  const before = c.world();
  const reply = await c.say('Kevin is under the weather Friday');
  assert.equal(reply.text, "I didn't follow that. Nothing changed. Did you mean one of these?");
  assert.deepEqual(
    reply.details.choices?.map((choice) => choice.label),
    ['Kevin Tran is out sick Fri Dec 18', 'Put Kevin Tran on Fri Dec 18', "Who's working Fri Dec 18?"],
  );
  assert.deepEqual(c.world(), before);
  const callout = await c.press(reply, 'Kevin Tran is out sick Fri Dec 18');
  assert.match(callout.text, /^Kevin Tran out sick Fri Dec 18/);
  assert.ok(c.pending());
});

test('a call-out that also asks for cover is the call-out, whose preview proposes the cover', async () => {
  for (const message of [
    "Rose can't make it Saturday, find cover",
    "Rose can't make it Saturday, fill her spot",
    'Rose called out Saturday, find someone for her shift',
    'Rose is out sick Saturday so get someone to cover',
  ]) {
    const c = await conversation();
    const reply = await c.say(message);
    assert.match(reply.text, /^Rose Baker (?:unavailable|out sick) Sat Dec 19/, message);
    c.apply();
    const saturday = c
      .world()
      .assignments.filter((a) => a.date === '2026-12-19' && a.shift === 'day')
      .map((a) => a.staffId);
    assert.ok(
      !saturday.includes('rose-baker') && saturday.includes('lily-chen'),
      `${message}: ${saturday.join(', ')}`,
    );
  }
});

test('two changes in one message change nothing and come back as one-at-a-time choices', async () => {
  const c = await conversation();
  const before = c.world();
  const reply = await c.say('Maria is out Saturday and put Ben on Sunday');
  assert.equal(reply.text, "That's more than one change, so nothing changed. Send them one at a time:");
  assert.deepEqual(
    reply.details.choices?.map((choice) => choice.message),
    ['Maria is out Saturday', 'put Ben on Sunday'],
  );
  assert.equal(c.pending(), null);
  assert.deepEqual(c.world(), before);
});

test('"Are 3 CNAs required Saturday day?" answers from the rules, then from a one-off once there is one', async () => {
  const c = await conversation();
  assert.equal(
    (await c.say('Are 3 CNAs required Saturday day?')).text,
    "No, not 3: Sat Dec 19 day needs 2 CNAs, 1 with memory care (every Saturday's rule). Booked: Maria Garcia and Rose Baker.",
  );
  assert.equal(
    (await c.say('Are 2 CNAs required on Saturday day shift?')).text,
    "Yes: Sat Dec 19 day needs 2 CNAs, 1 with memory care (every Saturday's rule). Booked: Maria Garcia and Rose Baker.",
  );
  await c.say('This Saturday day shift needs 3 CNAs, 2 with memory care');
  c.apply();
  assert.equal(
    (await c.say('Are 3 CNAs required Saturday day?')).text,
    'Yes: Sat Dec 19 day needs 3 CNAs, 2 with memory care (a one-off for Sat Dec 19). Booked: Maria Garcia and Rose Baker.',
  );
  assert.equal(
    (await c.say('What does Saturday day need?')).text,
    [
      'Sat Dec 19 day needs:',
      "• 1 RN (every Saturday's rule). Booked: Grace Lee.",
      '• 3 CNAs, 2 with memory care (a one-off for Sat Dec 19). Booked: Maria Garcia and Rose Baker.',
      "• 1 Med Tech, 1 with med pass (every Saturday's rule). Booked: Claire Wood.",
    ].join('\n'),
  );
});

test('a count of certified staff is checked against the certified posts, not the total', async () => {
  const c = await conversation();
  await c.say('This Saturday day shift needs 3 CNAs, 2 with memory care');
  c.apply();
  const booked =
    'Sat Dec 19 day needs 3 CNAs, 2 with memory care (a one-off for Sat Dec 19). Booked: Maria Garcia and Rose Baker.';
  assert.equal((await c.say('Are 2 memory care CNAs required Saturday day?')).text, `Yes: ${booked}`);
  assert.equal(
    (await c.say('Are 3 memory care CNAs required Saturday day?')).text,
    `No, not 3 with memory care: ${booked}`,
  );
  assert.equal((await c.say('Are 3 CNAs required Saturday day?')).text, `Yes: ${booked}`);
});

test("a full day says why the person can't take over in their own role, once per weekday", async () => {
  const c = await conversation();
  assert.equal(
    (await c.say('Can Ben cover Saturday?')).text,
    "No: Sat Dec 19 is full, and Ben would get 8h rest around Sun Dec 20 evening (needs 10h) and Ben doesn't usually work Saturday days or evenings.",
  );
});

test('a hard rule is named before anything the person could agree to stretch, in chat and the inspector', async () => {
  const c = await conversation();
  const thursday = (await c.say('Can Kevin cover Thursday day?')).text;
  assert.match(
    thursday,
    /^No: Kevin is already on the night shift that day; moved to day, Kevin would get 0h rest/,
  );
  assert.doesNotMatch(thursday, /usually/);
  assert.match(
    (await c.say('Put Kevin on Thursday day')).text,
    /^Kevin is already on the night shift that day/,
  );
  const view = inspectView(c.world(), { date: '2026-12-17', shift: 'day', role: 'CNA', skill: null });
  assert.equal(
    view.blocked.find((b) => b.name === 'Kevin Tran')?.why,
    'Kevin is already on the night shift that day',
  );
});

test('what the app wrote reaches the model with no reason for leave; what the manager typed goes as typed', async () => {
  const requests: { system: string[]; user: string }[] = [];
  const model = new MockLanguageModelV3({
    doGenerate: async ({ prompt }) => {
      requests.push({
        system: prompt.flatMap((m) => (m.role === 'system' ? [m.content] : [])),
        user: JSON.stringify(prompt.filter((m) => m.role !== 'system')),
      });
      const date = requests.length === 1 ? '2026-12-20' : '2026-12-21';
      return {
        content: [
          {
            type: 'tool-call',
            toolCallId: `t${requests.length}`,
            toolName: 'who_is_working',
            input: JSON.stringify({ dates: [date], staff: 'Tessa Martin' }),
          },
        ],
        finishReason: { unified: 'tool-calls', raw: undefined },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 1, text: 1, reasoning: undefined },
        },
        warnings: [],
      };
    },
  });
  const translator: Translator = { label: 'Claude · test', vendor: 'Anthropic', model };
  const local = await conversation();
  const unsure = await local.say('Kevin is under the weather Friday');
  // A button's draft: the app's words, with the kind of leave in them.
  const drafted = await local.press(unsure, 'Kevin Tran is out sick Fri Dec 18');
  assert.match(drafted.text, /^Kevin Tran out sick Fri Dec 18/);
  const c = await conversation(translator, undefined, local.store);
  const first = await c.say('Tessa is sick, is she working Sunday?');
  assert.match(first.text, /Tessa Martin is out sick Sun Dec 20/);
  await c.say('How about Monday?');
  assert.equal(requests.length, 2);

  const [instructions, situation] = requests[1]?.system ?? [];
  assert.equal(instructions, requests[0]?.system[0], 'the instructions are the same on every call');
  assert.match(situation ?? '', /^Waiting for Apply: "Kevin Tran out Fri Dec 18" \(callout \{[^}]*\}\)$/m);
  assert.match(situation ?? '', /^Your last reply: .*Tessa Martin is out Sun Dec 20/m);
  const user = requests[1]?.user ?? '';
  assert.match(user, /- Kevin Tran is out Fri Dec 18\\n/);
  assert.match(user, /- Tessa is sick, is she working Sunday\?\\n/);
  assert.match(user, /New message:\\nHow about Monday\?/);
  const appWritten = `${situation}\n${user.replace('Tessa is sick, is she working Sunday?', '')}`;
  assert.doesNotMatch(appWritten, /sick|pto|personal/i);
});

test('"fill it" fills what the newest change left open, and asks when that is several or nothing', async () => {
  const added = (reply: {
    details: {
      proposal?: { diff: { added: { staffId: string; date: string; shift: string; role: string }[] } };
    };
  }) => (reply.details.proposal?.diff.added ?? []).map((a) => `${a.staffId} ${a.date} ${a.shift} ${a.role}`);
  for (const message of ['and fill it', 'fill that opening', 'Fill them']) {
    const c = await conversation();
    await c.say('This Saturday day shift needs 3 CNAs');
    c.apply();
    const fill = await c.say(message);
    assert.deepEqual(added(fill), ['lily-chen 2026-12-19 day CNA'], message);
    assert.equal(fill.details.proposal?.diff.removed.length, 0, message);
  }

  const c = await conversation();
  const nothing = await c.say('fill it');
  assert.equal(nothing.details.proposal, undefined);
  assert.match(nothing.text, /^Which shifts\?/);
  await c.say('Maria is on PTO Thursday through Sunday');
  c.apply();
  const which = await c.say('fill it');
  assert.equal(which.text, 'Which one: Thu Dec 17 day CNAs or Sat Dec 19 day CNAs?');
  const saturday = await c.press(which, 'Fill Sat Dec 19 day CNAs');
  assert.ok(added(saturday).every((a) => a.includes('2026-12-19 day CNA')));
  // "Fill all that are left" is the week, not a reference.
  assert.ok(added(await c.say('Fill all that are left')).some((a) => !a.includes('2026-12-19')));
});

test('each choice of which post "it" means answers for its own post, certified or not', async () => {
  const c = await conversation();
  await c.say('This Thursday day shift needs 4 CNAs, 2 with memory care');
  c.apply();
  const answers = [];
  for (const label of ['Thu Dec 17 day CNA · memory care', 'Thu Dec 17 day CNA']) {
    const which = await c.say('Who can cover it?');
    assert.equal(which.text, 'Which one: Thu Dec 17 day CNA · memory care or Thu Dec 17 day CNA?');
    answers.push((await c.press(which, label)).text);
  }
  assert.match(answers[0] ?? '', /^For Thu Dec 17 day CNA · memory care: no direct cover/);
  assert.match(answers[1] ?? '', /^For Thu Dec 17 day CNA \(2 open\): Lily Chen .* could\.$/);
});

test('"put her on it" after a yes to "can Lily cover" previews the booking that answer suggested', async () => {
  const added = (reply: {
    details: { proposal?: { diff: { added: { staffId: string; date: string; shift: string }[] } } };
  }) => (reply.details.proposal?.diff.added ?? []).map((a) => `${a.staffId} ${a.date} ${a.shift}`);
  for (const follow of ['Great, put her on it', 'put them on it', 'book her', 'ok, put him on that shift']) {
    const c = await conversation();
    assert.equal(
      (await c.say('Can Lily cover Thursday day?')).text,
      'Yes, Lily Chen could take the open Thu Dec 17 day CNA.',
    );
    const booked = await c.say(follow);
    assert.deepEqual(added(booked), ['lily-chen 2026-12-17 day'], follow);
    assert.deepEqual(booked.details.proposal?.diff.removed, [], follow);
  }
  // With nothing suggested, a pronoun still asks for the name.
  const c = await conversation();
  await c.say('Who is working Friday?');
  assert.match((await c.say('put her on it')).text, /^Say who you mean by name/);
});
