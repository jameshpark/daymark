import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversation } from './conversation';

// The challenge's own sentences, and the everyday questions around them, read with no key.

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
