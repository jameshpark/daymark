import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coverageOn, openPosts } from '../src/scheduler/coverage';
import { conversation } from './conversation';
import { facts } from './facts';

// The README's hard Saturday on the seed, held to the literal state after every step: who is on
// Saturday's day CNA posts, what's open, Maria's leave, the asks on record and what a cover
// question answers.

const SAT = '2026-12-19';
const NEXT_SAT = '2026-12-26';
const SHORT =
  'Sat Dec 19 is short at least 1: 4 hold memory care; Ben and Maria are out; Caleb and Priya can cover at most 2 of the 3 certified posts. However the day is arranged, one stays open without outside cover.';

test('the hard Saturday: a dated need, PTO once, a no then a yes, a yes, a call-out, and an undo that restores it exactly', async () => {
  const c = await conversation();
  const state = () => {
    const world = c.world();
    const cna = coverageOn(world, SAT).find((x) => x.shift === 'day' && x.role === 'CNA');
    return {
      need: `${cna?.rule.total} (${cna?.rule.skilled} ${cna?.rule.skill})`,
      on: c.holders(SAT, 'day', 'CNA'),
      open: openPosts(world, [SAT]).map((p) => `${p.shift} ${p.role}${p.skill ? ` ${p.skill}` : ''}`),
      maria: world.absences.filter((a) => a.staffId === 'maria-garcia').map((a) => `${a.start} ${a.kind}`),
      asks: world.offers.map((o) => `${o.staffId} ${o.post.date} ${o.post.shift} ${o.status}`).sort(),
    };
  };
  const start = state();
  assert.deepEqual(start, {
    need: '2 (1 memory_care)',
    on: ['maria-garcia', 'rose-baker'],
    open: [],
    maria: [],
    asks: [],
  });

  // 1. A certified minimum for this Saturday only, on top of the standing rule.
  const need = await c.say('This Saturday day shift needs 3 CNAs, 2 with memory care');
  assert.equal(
    need.text,
    'Day CNA 2 (1 memory care) → 3 (2 memory care) on Sat Dec 19 only · Dec 14 – 20: adds 1 CNA post, 1 open',
  );
  assert.deepEqual(state(), start, 'nothing moves before Apply');
  c.apply();
  assert.deepEqual(state(), { ...start, need: '3 (2 memory_care)', open: ['day CNA memory_care'] });

  // 2. Maria's PTO is recorded once, and her post opens with nobody to take it outright.
  const pto = await c.say('Maria is on PTO Saturday');
  assert.equal(
    pto.text,
    'Maria Garcia on PTO Sat Dec 19 · 1 memory care CNA newly open, 2 open in total · 2 people to ask',
  );
  assert.deepEqual(
    pto.details.fixes?.map((f) => f.text),
    ['Ask Ben Hall: usually off Saturday days, 8/16h', 'Ask Caleb Reed: overtime, 40 → 48h'],
  );
  c.apply();
  const afterPto = {
    need: '3 (2 memory_care)',
    on: ['rose-baker'],
    open: ['day CNA memory_care', 'day CNA memory_care'],
    maria: [`${SAT} pto`],
    asks: [],
  };
  assert.deepEqual(state(), afterPto);

  // 3. Caleb is asked and says no; the no ranks him last. Then he changes his mind.
  const askCaleb = await c.press(pto, 'Ask Caleb');
  assert.equal(askCaleb.details.outreach?.to, 'Caleb Reed');
  assert.equal(c.pending(), null, 'asking is a draft, not a change');
  const no = await c.press(askCaleb, 'Caleb said no');
  assert.equal(no.text.split(' · ')[0], 'Caleb Reed said no to Sat Dec 19 day CNA');
  assert.deepEqual(
    no.details.fixes?.map((f) => f.text),
    ['Ask Ben Hall: usually off Saturday days, 8/16h', 'Ask Caleb Reed: said no, overtime, 40 → 48h'],
  );
  c.apply();
  assert.deepEqual(state(), { ...afterPto, asks: [`caleb-reed ${SAT} day declined`] });

  // 4. Ben is asked and agrees, then Caleb's later yes is taken.
  const askBen = await c.press(no, 'Ask Ben');
  const ben = await c.press(askBen, 'Ben agreed');
  assert.equal(
    ben.text,
    'Ben agreed to work Sat Dec 19 day CNA · memory care · 1 memory care CNA still open Sat Dec 19',
  );
  c.apply();
  assert.deepEqual(state(), {
    ...afterPto,
    on: ['ben-hall', 'rose-baker'],
    open: ['day CNA memory_care'],
    asks: [`ben-hall ${SAT} day agreed`, `caleb-reed ${SAT} day declined`],
  });

  const caleb = await c.say('Caleb agreed');
  assert.equal(caleb.text, 'Caleb agreed to work Sat Dec 19 day CNA · memory care');
  c.apply();
  const full = {
    ...afterPto,
    on: ['ben-hall', 'caleb-reed', 'rose-baker'],
    open: [],
    asks: [`ben-hall ${SAT} day agreed`, `caleb-reed ${SAT} day agreed`],
  };
  assert.deepEqual(state(), full);

  // 5. Ben calls out. Maria's PTO stays, and the roster can't cover the day however it's arranged.
  const out = await c.say('Ben called out sick Saturday');
  assert.equal(out.text, 'Ben Hall out sick Sat Dec 19 · 1 memory care CNA newly open · needs outside cover');
  assert.deepEqual(out.details.notes, [SHORT]);
  assert.deepEqual(
    out.details.fixes?.map((f) => [f.label, f.message, f.kind]),
    [
      [
        'Draft an outside-cover request',
        'Draft an outside-cover request for Sat Dec 19 day CNA with memory care',
        'outside',
      ],
    ],
  );
  // The preview and the cover question count the same people: not those already on the shift.
  const census =
    '4 not certified for memory care, 3 already working that day, 2 need rest between shifts, 1 out sick, 1 on PTO';
  assert.deepEqual(
    out.details.gaps?.map((g) => g.reason),
    [census],
  );
  c.apply();
  const short = { ...full, on: ['caleb-reed', 'rose-baker'], open: ['day CNA memory_care'] };
  assert.deepEqual(state(), short);
  assert.equal(
    (await c.say('Who can cover Saturday day CNA?')).text,
    `For Sat Dec 19 day CNA · memory care: no direct cover (${census}). ${SHORT}`,
  );

  // The request is a draft for one dated opening: nothing is sent, booked or written.
  const facts0 = facts(c.store);
  const request = await c.say('Draft an outside-cover request for Sat Dec 19 day CNA with memory care');
  assert.equal(
    request.text,
    "Here's a request for outside cover for Sat Dec 19 day CNA · memory care, to send to an agency or a sister community. Nothing is sent or booked.",
  );
  assert.equal(
    request.details.request?.text,
    "Hi, Willow House needs one CNA with memory care certification on Sat Dec 19, day shift 7am-3pm (8 hours). Can you cover it? Please confirm who's coming.",
  );
  assert.equal(request.change, null);
  assert.equal(c.pending(), null);
  assert.equal(facts(c.store), facts0);

  // 6. Next Saturday keeps the standing rule.
  const next = coverageOn(c.world(), NEXT_SAT).find((x) => x.shift === 'day' && x.role === 'CNA');
  assert.deepEqual([next?.rule.total, next?.rule.skilled], [2, 1]);
  assert.match(
    (await c.say("Who's working Saturday Dec 26 day?")).text,
    /^Sat Dec 26 day\nDay: 1 RN open, 1 CNA · memory care open, 1 CNA open, 1 Med Tech · med pass open\.$/,
  );

  // 7. A call-out logged for the wrong person is undone, and every fact is as it was.
  const before = facts(c.store);
  await c.say('Rose called out sick Saturday');
  c.apply();
  assert.notEqual(facts(c.store), before);
  assert.equal((await c.say('Undo')).text, 'Undid: Rose Baker out sick Sat Dec 19.');
  assert.equal(facts(c.store), before);
  assert.deepEqual(state(), short);
});
