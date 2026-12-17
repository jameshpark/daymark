import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ruleFor } from '../src/scheduler/coverage';
import { conversation } from './conversation';
import { facts } from './facts';
import { scripted, type Call } from './table';

// A weekly rule takes effect on its own start date: what it fills, and what Undo puts back.

test('a rule starting next week fills from next week, never the week on screen', async () => {
  const c = await conversation();
  const reply = await c.say('Starting next week Thursdays need 3 CNAs on day shift and fill them');
  assert.match(reply.text, /^Day CNA 2 → 3 every Thursday, from Mon Dec 21 on; fills 3 of 3 openings/);
  const added = reply.details.proposal?.diff.added ?? [];
  assert.ok(added.length > 0);
  assert.deepEqual([...new Set(added.map((a) => a.date))], ['2026-12-24']);
  c.apply();
  assert.equal(ruleFor(c.world(), '2026-12-17', 'day', 'CNA').total, 2, 'this Thursday keeps its rule');
});

test('Undo of a rule edit puts back exactly the rows it replaced, or their absence', async () => {
  let next: Call = ['ask', { question: 'Which?' }];
  const c = await conversation(scripted(() => ({ call: next })));
  const saturday = (total: number, from?: string): Call => [
    'set_coverage',
    { rules: [{ days: ['saturday'], shift: 'day', role: 'CNA', total }], ...(from && { from }) },
  ];
  const start = facts(c.store);
  next = saturday(3, '2026-12-18');
  await c.say('step');
  c.apply();
  const friday = facts(c.store);
  next = saturday(4);
  await c.say('step');
  c.apply();
  assert.match((await c.say('Undo')).text, /^Undid/);
  assert.equal(facts(c.store), friday);
  assert.match((await c.say('Undo')).text, /^Undid/);
  assert.equal(facts(c.store), start);
});
