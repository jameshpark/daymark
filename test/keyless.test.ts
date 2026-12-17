import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversation } from './conversation';

// What a manager types with no model key: staffing rules, call-outs, swaps and the everyday
// questions around them, read by the app's own grammar.

test('a staffing rule naming its shift once, after the last count, covers every count', async () => {
  const c = await conversation();
  const reply = await c.say('On weekends we need 3 CNAs, 2 med techs and 1 RN on day shift');
  assert.equal(
    reply.text,
    'Day CNA 2 → 3 every Saturday and Sunday; day Med Tech 1 → 2 every Saturday and Sunday, from Wed Dec 16 on · Dec 14 – 20: adds 2 CNA posts, 2 open; adds 2 Med Tech posts, 2 open',
  );
  assert.ok(reply.details.notes?.includes('Day RN is already 1 every Saturday and Sunday.'));
  const nights = await c.say('3 CNAs and 1 RN on weekend nights');
  assert.match(nights.text, /^Night CNA 1 → 3 every Saturday and Sunday/);
});

test('taking someone off a shift reads the same however the manager asks for the gap to be filled', async () => {
  for (const message of [
    'Take Caleb off Friday and find cover',
    'Swap out Caleb on Friday and fill the gap',
    'Swap Caleb out Friday and auto-fill',
    'Take Caleb off Friday',
  ]) {
    const c = await conversation();
    assert.equal((await c.say(message)).text, "Ben takes Caleb's Fri Dec 18 day", message);
    c.apply();
    assert.deepEqual(
      c
        .world()
        .assignments.filter((a) => a.date === '2026-12-18' && a.shift === 'day' && a.role === 'CNA')
        .map((a) => a.staffId)
        .sort(),
      ['ava-wilson', 'ben-hall'],
      message,
    );
  }
});

test("one person's shifts, as a yes or no for a day or a list for the week", async () => {
  const c = await conversation();
  assert.equal(
    (await c.say('Is Maria working Friday?')).text,
    "No: Maria Garcia isn't scheduled Fri Dec 18.",
  );
  assert.equal(
    (await c.say('Is Maria working Saturday?')).text,
    'Yes: Maria Garcia works Sat Dec 19 day (CNA · memory care).',
  );
  assert.equal(
    (await c.say('When is Maria working this week?')).text,
    'Maria Garcia, Dec 14 – 20: Mon Dec 14 day (CNA · memory care), Tue Dec 15 day (CNA · memory care), Wed Dec 16 day (CNA · memory care), Thu Dec 17 day (CNA · memory care) and Sat Dec 19 day (CNA · memory care).',
  );
  await c.say('Maria is on PTO Saturday');
  c.apply();
  assert.equal(
    (await c.say('Is Maria working Saturday?')).text,
    "No: Maria Garcia isn't scheduled Sat Dec 19. Maria Garcia is on PTO Sat Dec 19.",
  );
});

test('who is on shift right now reads the shift on the floor at this hour', async () => {
  const morning = await conversation();
  assert.equal(
    (await morning.say('Who is on shift right now?')).text,
    'Wed Dec 16 day\nDay: Grace Lee (RN), Maria Garcia (CNA · memory care), Lily Chen (CNA), Amir Ali (Med Tech · med pass).',
  );
  const late = await conversation(null, new Date(2026, 11, 17, 2));
  assert.match((await late.say("Who's working now?")).text, /^Wed Dec 16 night\nNight: /);
});

test('a call-out that asks for its cover as a question previews the call-out with its cover', async () => {
  for (const [setup, message, who, day] of [
    [null, 'Rose called in sick for Saturday, who can cover?', 'rose-baker', '2026-12-19'],
    [null, "Rose's sick Saturday, can you find someone?", 'rose-baker', '2026-12-19'],
    [null, 'Rose is out Saturday. Who could cover her shift?', 'rose-baker', '2026-12-19'],
    [null, 'Rose is out Saturday, can someone cover?', 'rose-baker', '2026-12-19'],
    [
      'Put Lily on Thursday day',
      'Lily called in sick for Thursday, who can cover?',
      'lily-chen',
      '2026-12-17',
    ],
    ['Put Lily on Thursday day', "Lily's sick Thursday, can you find someone?", 'lily-chen', '2026-12-17'],
  ] as const) {
    const c = await conversation();
    if (setup) {
      await c.say(setup);
      c.apply();
    }
    const reply = await c.say(message);
    assert.ok(c.pending(), `${message}: ${reply.text}`);
    const diff = reply.details.proposal?.diff;
    assert.deepEqual(
      diff?.removed.map((a) => [a.staffId, a.date]),
      [[who, day]],
      message,
    );
    assert.equal(diff?.added.length, 1, message);
    assert.deepEqual(
      diff?.absencesAdded.map((a) => [a.staffId, a.start]),
      [[who, day]],
      message,
    );
  }
});

test('a question or a stop before the ask for cover changes nothing', async () => {
  for (const [message, expected] of [
    ['Is Rose out Saturday, who can cover?', null],
    ["Rose isn't out Saturday, who can cover?", null],
    ["Don't mark Rose out Saturday, who can cover?", "OK, I won't change anything."],
  ] as const) {
    const c = await conversation();
    const reply = await c.say(message);
    assert.equal(c.pending(), null, `${message}: ${reply.text}`);
    if (expected) assert.equal(reply.text, expected, message);
  }
});

test('"we\'re short on Sunday, can you help?" answers what is open Sunday and who could take it', async () => {
  const c = await conversation();
  const reply = await c.say("We're short on Sunday, can you help?");
  assert.equal(c.pending(), null);
  assert.match(reply.text, /^1 open shift Sun Dec 20:\n• Sun Dec 20 day RN: /);
});

test("a question about one person's week answers with their shifts, however it is put", async () => {
  for (const message of [
    "What's Caleb working this week?",
    "What does Caleb's week look like?",
    "What's Caleb's schedule?",
  ]) {
    const c = await conversation();
    assert.match((await c.say(message)).text, /^Caleb Reed, Dec 14 – 20: Mon Dec 14 day \(CNA\)/, message);
  }
});

test('a bare yes or no while a preview waits points at its buttons and leaves it waiting', async () => {
  const c = await conversation();
  await c.say("Give Leo's Thursday to Noah");
  const waiting = c.pending();
  assert.ok(waiting);
  for (const message of ['no', 'yes', 'ok']) {
    const reply = await c.say(message);
    assert.equal(
      reply.text,
      'The preview above is still waiting. Apply writes it; Cancel sets it aside.',
      message,
    );
  }
  assert.equal(c.pending()?.id, waiting.id);
  assert.match((await c.say('cancel')).text, /^Cancelled: /);
});
