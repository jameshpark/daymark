import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversation } from './conversation';

// Whole conversations, held to the state after every step: what is waiting, what is written.

test('"cancel" sets aside the waiting preview even after a question in between', async () => {
  const c = await conversation();
  const before = c.world();
  const swap = await c.say('Swap Jordan and Priya on Tuesday');
  assert.equal(swap.text, 'Swaps Jordan and Priya on Tue Dec 15');
  assert.equal(c.pending()?.id, swap.id);

  const read = await c.say("Who's working Friday evening?");
  assert.match(read.text, /^Fri Dec 18 evening\n/);
  assert.equal(c.pending()?.id, swap.id);

  const cancelled = await c.say('cancel');
  assert.equal(cancelled.text, 'Cancelled: Swapped Jordan and Priya on Tue Dec 15. Nothing changed.');
  assert.equal(cancelled.details.cancels, swap.id);
  assert.equal(c.pending(), null);
  assert.equal(c.head(), 0);
  assert.deepEqual(c.world(), before);
});

test('"never mind" with nothing waiting says so and leaves the applied change for Undo', async () => {
  const c = await conversation();
  await c.say('Swap Jordan and Priya on Tuesday');
  c.apply();
  const after = c.world();
  assert.equal(c.head(), 1);

  await c.say("Who's working Tuesday?");
  const reply = await c.say('never mind');
  assert.equal(
    reply.text,
    'No preview is waiting, so there\'s nothing to cancel. Applied changes stay until you undo them: Undo takes back "Swapped Jordan and Priya on Tue Dec 15".',
  );
  assert.equal(reply.change, null);
  assert.equal(c.head(), 1);
  assert.equal(c.undo(), 'Swapped Jordan and Priya on Tue Dec 15');
  assert.deepEqual(c.world(), after);

  assert.equal((await c.say('cancel that')).change, null);
  assert.equal(c.head(), 1);
});
