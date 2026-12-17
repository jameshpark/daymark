import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page, type Route } from 'playwright';
import type { Diff, MessageView, ScheduleView, TranscriptView } from '../src/domain/api';
import { addDays, formatDay, weekStartOf } from '../src/domain/dates';
import { interpret } from '../src/server/chat/local';

/**
 * The README tour, the hard Saturday, and every kind of chat message, driven in a headless browser
 * against a fresh copy of the demo, at desktop and phone widths. Each step is
 * checked against the schedule API and the exact rows its change wrote, not the reply. Screenshots go to the folder
 * given (default data/proof). Chat mode comes from the environment, as for `npm run dev`; with no
 * API key, a scripted stand-in for the model answers the two paraphrases and reads everything else
 * as the grammar does, so previews and Apply are checked either way.
 *
 *   npx playwright install chromium-headless-shell   (once)
 *   npm run proof
 */

const out = process.argv[2] ?? 'data/proof';
const port = Number(process.env.PORT ?? 4080);
const base = `http://127.0.0.1:${port}`;
mkdirSync(out, { recursive: true });

/** Wording the local grammar doesn't read, as a model would read it. */
const PARAPHRASES: Record<string, { name: string; input: object }> = {
  'Kevin is under the weather Friday': {
    name: 'callout',
    input: { staff: 'Kevin', start: '__FRI__' },
  },
  'Sam needs Friday off for a dentist appointment': {
    name: 'callout',
    input: { staff: 'Sam', start: '__FRI__', kind: 'pto' },
  },
};
interface ChatMessage {
  role: string;
  content: string | { text?: string }[];
}
const text = (m: ChatMessage | undefined) =>
  typeof m?.content === 'string' ? m.content : (m?.content.map((p) => p.text ?? '').join('') ?? '');

/** The stand-in's tool call: a paraphrase as scripted, anything else as the grammar reads it. */
async function standIn(request: { messages: ChatMessage[] }) {
  const said = text(request.messages.at(-1)).split('New message:\n').at(-1)?.trim() ?? '';
  const system = request.messages
    .filter((m) => m.role === 'system')
    .map(text)
    .join('\n');
  const today = /Today is [^(]*\((\d{4}-\d{2}-\d{2})\)/.exec(system)?.[1] ?? '';
  const monday = addDays(/the week after starts (\d{4}-\d{2}-\d{2})/.exec(system)?.[1] ?? '', -7);
  const hit = PARAPHRASES[said];
  if (hit)
    return { name: hit.name, arguments: JSON.stringify(hit.input).replace('__FRI__', addDays(monday, 4)) };
  const { staff } = await week(monday);
  const reading = interpret(
    said,
    { today, week: monday, from: weekStartOf(today), hour: 9, rate: null, opened: [] },
    staff,
  );
  if (reading.kind === 'call') return { name: reading.name, arguments: JSON.stringify(reading.input) };
  const choices = (reading.choices ?? []).slice(0, 3).map((c) => c.message);
  return {
    name: 'ask',
    arguments: JSON.stringify({ question: reading.text, ...(choices.length && { choices }) }),
  };
}

const keyed =
  Boolean(process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY) && process.env.CHAT_MODE !== 'local';
const stand_in = keyed ? null : scriptedModel(port + 1);

const server = spawn(process.execPath, ['--import', 'tsx', 'src/server/main.ts'], {
  env: {
    ...process.env,
    PORT: String(port),
    DB_PATH: join(mkdtempSync(join(tmpdir(), 'daymark-')), 'db.sqlite'),
    ...(stand_in && {
      CHAT_MODE: 'openai',
      OPENAI_API_KEY: 'scripted',
      OPENAI_BASE_URL: `http://127.0.0.1:${port + 1}/v1`,
      OPENAI_MODEL: 'scripted',
    }),
  },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise<void>((resolve, reject) => {
  server.stdout.on('data', (chunk: Buffer) => {
    process.stdout.write(chunk);
    if (chunk.toString().includes('is running at')) resolve();
  });
  server.once('exit', (code) => reject(new Error(`The server exited with ${code}`)));
});

/** An OpenAI-compatible endpoint that answers each paraphrase with its tool call, and anything else with a question. */
function scriptedModel(at: number) {
  const stub = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      void standIn(JSON.parse(body) as { messages: ChatMessage[] }).then((call) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'scripted',
            object: 'chat.completion',
            created: 0,
            model: 'scripted',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [{ id: 'call-1', type: 'function', function: call }],
                },
                finish_reason: 'tool_calls',
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
        );
      });
    });
  });
  stub.listen(at, '127.0.0.1');
  return stub;
}

const failures: string[] = [];
function check(label: string, ok: boolean, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${label}${ok ? '' : `: ${detail}`}`);
  if (!ok) failures.push(label);
}

async function get<T>(path: string): Promise<T> {
  return (await fetch(base + path)).json() as Promise<T>;
}
const week = (monday?: string) => get<ScheduleView>(`/api/schedule${monday ? `?week=${monday}` : ''}`);
const open = (v: ScheduleView) => v.cells.reduce((n, c) => n + c.openSkilled + c.openGeneral, 0);
const shiftOf = (v: ScheduleView, name: string, date: string) => {
  const id = v.staff.find((s) => s.name === name)?.id;
  return v.cells.find((c) => c.date === date && c.assigned.some((a) => a.staffId === id))?.shift ?? null;
};
const counts = (c: { total: number; skilled: number } | null) => (c ? `${c.total}/${c.skilled}` : 'none');
/** Every row of a diff, as sorted lines: "+id date shift role", "-…", "away id start end", "rule …", "override …", "offer …". */
const rows = (d: Diff | undefined) =>
  d
    ? [
        ...d.added.map((a) => `+${a.staffId} ${a.date} ${a.shift} ${a.role}`),
        ...d.removed.map((a) => `-${a.staffId} ${a.date} ${a.shift} ${a.role}`),
        ...d.absencesAdded.map((a) => `away ${a.staffId} ${a.start} ${a.end}`),
        ...d.rules.map((r) => `rule ${r.weekday} ${r.shift} ${r.role} ${r.before.total}->${r.after.total}`),
        ...d.overrides.map(
          (o) => `override ${o.date} ${o.shift} ${o.role} ${counts(o.before)}->${counts(o.after)}`,
        ),
        ...d.offers.map(
          (o) =>
            `offer ${o.staffId} ${o.post.date} ${o.post.shift} ${o.post.role} ${o.before ?? 'none'}->${o.after ?? 'none'}`,
        ),
      ].sort()
    : [];
/** Every row a reply's change wrote. */
const wrote = (reply: MessageView | undefined) => rows(reply?.change?.diff);
const exactly = (reply: MessageView | undefined, rows: string[]) =>
  JSON.stringify(wrote(reply)) === JSON.stringify([...rows].sort());
const required = (v: ScheduleView, date: string, shift: string, role: string) =>
  v.cells
    .filter((c) => c.date === date && c.shift === shift && c.role === role)
    .reduce((n, c) => n + c.assigned.length - c.over + c.openSkilled + c.openGeneral, 0);

const { mode } = await get<TranscriptView>('/api/chat');
console.log(`Chat: ${mode.label}`);
const errors: string[] = [];
const browser = await chromium.launch().catch((error: unknown) => {
  server.kill('SIGTERM');
  stand_in?.close();
  throw error;
});

async function openPage(width: number, height: number): Promise<Page> {
  // Copy messages writes to the clipboard, and the proof reads it back.
  const context = await browser.newContext({
    viewport: { width, height },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(base);
  await page.waitForSelector('.grid');
  return page;
}

/** Sends from the composer (or clicks `start`) and returns the reply and who answered it. */
async function turn(page: Page, start: string | (() => Promise<void>)) {
  if (typeof start === 'string') {
    await page.getByLabel('Message the schedule assistant').fill(start);
    await page.keyboard.press('Enter');
  } else {
    await start();
  }
  await page.waitForSelector('.working', { state: 'detached' });
  const { messages } = await get<TranscriptView>('/api/chat');
  const reply = messages.at(-1);
  // Undo is always decided locally; anything else in model mode must not fall back.
  if (mode.kind === 'model') check('  no fallback', reply?.handledBy !== 'fallback', reply?.details.fallback);
  return reply;
}
const said = (reply: MessageView | undefined) => `${reply?.text ?? ''} ${JSON.stringify(wrote(reply))}`;

/** Sends a change and checks that what comes back is a preview, with nothing written yet. */
async function propose(page: Page, start: string | (() => Promise<void>), label: string) {
  const head = (await week()).head;
  const reply = await turn(page, start);
  check(
    `  ${label}: previewed, nothing written`,
    (await week()).head === head &&
      !reply?.change &&
      reply?.details.proposal?.applied === null &&
      (await page.locator('.decision .apply').count()) === 1,
    said(reply),
  );
  return reply;
}
/** Clicks Apply on the waiting preview and checks it wrote exactly the rows it showed. */
async function applyIt(page: Page, preview: MessageView | undefined) {
  const head = (await week()).head;
  const reply = await turn(page, () => page.locator('.decision .apply').click());
  const v = await week();
  check(
    '  Apply writes exactly the previewed rows and becomes the undo target',
    v.head === head + 1 &&
      v.undo?.id === v.head &&
      JSON.stringify(wrote(reply)) === JSON.stringify(rows(preview?.details.proposal?.diff)) &&
      (await page.locator('.decision .apply').count()) === 0 &&
      (await page.locator('.grid .proposed').count()) === 0,
    said(reply),
  );
  return reply;
}
const change = async (page: Page, start: string | (() => Promise<void>), label: string) =>
  applyIt(page, await propose(page, start, label));

try {
  const page = await openPage(1440, 900);
  const first = await week();
  const [thu, fri, sat, sun, nextSat] = [3, 4, 5, 6, 12].map((d) => addDays(first.week, d)) as [
    string,
    string,
    string,
    string,
    string,
  ];
  const ring = () => page.locator('.coverage b').innerText();
  // Tiles and replies fade in, so a screenshot waits until every animation that ends has.
  // It polls: a transition the page replaces mid-run can leave its promise unsettled.
  const settled = (p: Page) =>
    p.waitForFunction(() =>
      document
        .getAnimations()
        .every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity),
    );
  const shot = async (name: string, on = page) => {
    await settled(on);
    await on.screenshot({ path: join(out, `${name}.png`) });
  };
  const composer = page.getByLabel('Message the schedule assistant');
  /**
   * The grid, the ring and the no-backup marks say what the schedule API says. The marks
   * stay off until the legend's switch turns them on.
   */
  const agree = async (step: string) => {
    const v = await week();
    const status = await page.locator('.coverage').innerText();
    const empty = await page.locator('.grid .position.empty').count();
    const marks = () => page.locator('.grid .position.thin').count();
    const hidden = await marks();
    const toggle = page.getByRole('button', { name: 'Show posts with no backup' });
    const thin = (await toggle.count()) ? await toggle.click().then(marks) : 0;
    if (thin) await toggle.click();
    const backups = v.cells.reduce((n, c) => n + c.noBackup.length, 0);
    check(
      `  ${step}: the grid, the ring and the schedule agree`,
      empty === open(v) &&
        hidden === 0 &&
        thin === backups &&
        status.includes(open(v) ? `${open(v)} open` : 'Fully staffed'),
      `grid ${empty} open, ${hidden} thin by default, ${thin} when shown; schedule ${open(v)} open, ${backups} thin; ${status}`,
    );
  };

  check('first load: 60 of 63 filled, 3 open', (await ring()) === '60 of 63 filled' && open(first) === 3);
  check('first load: Monday and Tuesday read as past', (await page.locator('.date.past').count()) === 2);
  await agree('first load');
  await shot('01-first-load');

  await page.setViewportSize({ width: 1280, height: 720 });
  let preview = await propose(
    page,
    () => page.getByRole('button', { name: 'Fill all open shifts' }).click(),
    'fill',
  );
  const box = await page.locator('.decision .apply').boundingBox();
  check(
    'at 1280x720 the fill preview reads "Fills 2 shifts · 1 RN still open" with Apply in view',
    (preview?.text ?? '').startsWith('Fills 2 shifts · 1 RN still open') &&
      !!box &&
      box.y >= 0 &&
      box.y + box.height <= 720,
    `${preview?.text} ${JSON.stringify(box)}`,
  );
  await shot('02-fill-preview-1280');
  await page.setViewportSize({ width: 1440, height: 900 });
  const card = page.locator('.card.preview');
  check(
    'the preview shows proposed tiles and the gap it would leave, and holds the messages',
    (await page.locator('.grid .proposed').count()) === 2 &&
      (await card.innerText()).includes('Would stay open') &&
      (await card.locator('.fixes button').count()) === 0 &&
      (await card.locator('.tell button').isDisabled()),
    await card.innerText(),
  );
  await shot('02-fill-preview');
  await page.locator('.grid .position.proposed').first().click();
  await page.waitForSelector('.drawer[open] .reason');
  const proposal = await page.locator('.drawer[open]').innerText();
  check(
    'a proposed tile opens the person proposed and why, not an open position',
    (await page.locator('#drawer-title').innerText()) === 'Lily Chen' &&
      proposal.includes('Proposed: not on the schedule until you apply') &&
      proposal.includes('Why Lily:'),
    proposal,
  );
  await page.keyboard.press('Escape');

  let reply = await applyIt(page, preview);
  let v = await week();
  check(
    'fill writes exactly the two posts it can and lists who to ask for the third',
    open(v) === 1 &&
      exactly(reply, [`+anika-patel ${fri} evening LPN`, `+lily-chen ${thu} day CNA`]) &&
      (await page.locator('.fixes li').first().innerText()).startsWith('Ask Nina Shah'),
    said(reply),
  );
  await agree('filled');
  await shot('02-fill');

  // An ask is a draft: nothing is booked until the answer is recorded and applied.
  let head = v.head;
  await page.locator('.fixes button').first().click();
  check(
    'the first way to close it drafts the ask, without sending it',
    (await composer.inputValue()) === `Ask Nina Shah to work ${formatDay(sun)} day RN` &&
      (await week()).head === head,
    await composer.inputValue(),
  );
  reply = await turn(page, () => page.keyboard.press('Enter'));
  const outreach = await page.locator('.card').last().innerText();
  check(
    'asking Nina drafts a message and records nothing',
    (await week()).head === head &&
      !reply?.details.proposal &&
      reply?.details.outreach?.to === 'Nina Shah' &&
      outreach.includes('Hi Nina'),
    outreach,
  );
  const answers = page.locator('.card').last().locator('.answers');
  check(
    'the ask card answers with a yes and a no of its own',
    (await answers.getByRole('button').allInnerTexts()).join(' | ') === 'Said yes | Said no',
    (await answers.getByRole('button').allInnerTexts()).join(' | '),
  );
  reply = await change(
    page,
    () => answers.getByRole('button', { name: 'Nina said yes' }).click(),
    'Nina agreed',
  );
  check('the answer buttons retire once she has answered', (await page.locator('.answers').count()) === 0);
  v = await week();
  check(
    'her yes books Nina past her usual days and records the yes, nothing else',
    open(v) === 0 &&
      (await ring()) === '63 of 63 filled' &&
      exactly(reply, [`+nina-shah ${sun} day RN`, `offer nina-shah ${sun} day RN none->agreed`]),
    said(reply),
  );
  check('the ways to close it are no longer offered', (await page.locator('.fixes').count()) === 0);
  await agree('Nina booked');
  const tell = await page.locator('.card .tell li').last().innerText();
  check('the card says who to tell', tell === `Nina S.: new shift ${formatDay(sun)} day 7a-3p`, tell);
  await shot('03-agreed');
  const showBackup = page.getByRole('button', { name: 'Show posts with no backup' });
  await showBackup.click();
  await page.locator('.position.thin').first().click();
  await page.waitForSelector('.drawer[open] details');
  const note = await page.locator('.drawer .note').first().innerText();
  check(
    'the inspector says nobody else could take a no-backup post without asking',
    note === 'No direct cover: nobody else could take this without asking.',
    note,
  );
  await shot('03b-no-backup');
  await page.keyboard.press('Escape');
  await showBackup.click();

  // The hard Saturday: a one-off need, PTO, a no, a yes, a late yes and a call-out.
  reply = await change(page, 'This Saturday day shift needs 3 CNAs, 2 with memory care', 'Saturday need');
  v = await week();
  check(
    'a dated need is for that Saturday only, and adds one open post',
    exactly(reply, [`override ${sat} day CNA none->3/2`]) &&
      required(v, sat, 'day', 'CNA') === 3 &&
      required(await week(addDays(first.week, 7)), nextSat, 'day', 'CNA') === 2 &&
      open(v) === 1,
    said(reply),
  );
  await agree('Saturday need');

  preview = await propose(page, 'Maria is on PTO Saturday', 'Maria PTO');
  check(
    'the PTO preview says what stays open and who could be asked',
    (preview?.text ?? '') ===
      'Maria Garcia on PTO Sat Dec 19 · 1 memory care CNA newly open, 2 open in total · 2 people to ask' &&
      JSON.stringify(preview?.details.fixes?.map((f) => f.label)) ===
        JSON.stringify(['Ask Ben', 'Ask Caleb']),
    said(preview),
  );
  reply = await applyIt(page, preview);
  check(
    'PTO takes Maria off once and records her leave',
    exactly(reply, [`-maria-garcia ${sat} day CNA`, `away maria-garcia ${sat} ${sat}`]),
    said(reply),
  );

  head = (await week()).head;
  await page.locator('.history > div').last().getByRole('button', { name: 'Ask Caleb' }).click();
  reply = await turn(page, () => page.keyboard.press('Enter'));
  check(
    'asking Caleb drafts a message naming the overtime, and records nothing',
    (await week()).head === head &&
      !reply?.details.proposal &&
      reply?.details.outreach?.to === 'Caleb Reed' &&
      (reply.text ?? '').includes('overtime, 40 → 48h'),
    said(reply),
  );
  await shot('04-ask');
  reply = await change(
    page,
    () => page.getByRole('button', { name: 'Caleb said no' }).click(),
    'Caleb said no',
  );
  check(
    'his no is recorded, books nothing, and ranks him last',
    exactly(reply, [`offer caleb-reed ${sat} day CNA none->declined`]) &&
      JSON.stringify(reply?.details.fixes?.map((f) => f.text)) ===
        JSON.stringify([
          'Ask Ben Hall: usually off Saturday days, 8/16h',
          'Ask Caleb Reed: said no, overtime, 40 → 48h',
        ]),
    said(reply),
  );
  await page.locator('.history > div').last().getByRole('button', { name: 'Ask Ben' }).click();
  await turn(page, () => page.keyboard.press('Enter'));
  reply = await change(page, () => page.getByRole('button', { name: 'Ben said yes' }).click(), 'Ben agreed');
  check(
    'Ben’s yes books exactly the post he was asked about',
    exactly(reply, [`+ben-hall ${sat} day CNA`, `offer ben-hall ${sat} day CNA none->agreed`]),
    said(reply),
  );
  await agree('Ben booked');

  // Something unrelated lands in between: cancelled once, then applied.
  head = (await week()).head;
  await propose(page, 'Swap Ava and Jordan on Friday', 'swap');
  reply = await turn(page, () => page.locator('.decision .dismiss').click());
  check(
    'Cancel writes nothing and retires the preview',
    (await week()).head === head &&
      !reply?.change &&
      (await page.locator('.decision .apply').count()) === 0 &&
      (await page.locator('.grid .proposed').count()) === 0 &&
      (await page.locator('.decision.done').last().innerText()).startsWith('Cancelled'),
    said(reply),
  );
  reply = await change(page, 'Swap Ava and Jordan on Friday', 'swap');
  check(
    'swap trades their Friday shifts and nothing else',
    exactly(reply, [
      `-ava-wilson ${fri} day CNA`,
      `+ava-wilson ${fri} evening CNA`,
      `-jordan-park ${fri} evening CNA`,
      `+jordan-park ${fri} day CNA`,
    ]),
    said(reply),
  );

  preview = await propose(page, 'Caleb agreed', 'Caleb agreed');
  check(
    'Caleb changing his mind resolves to the post he said no to, planned at the current schedule',
    preview?.details.proposal?.head === (await week()).head &&
      JSON.stringify(rows(preview.details.proposal.diff)) ===
        JSON.stringify([`+caleb-reed ${sat} day CNA`, `offer caleb-reed ${sat} day CNA declined->agreed`]) &&
      (await page.locator('.grid .proposed').count()) > 0,
    said(preview),
  );
  await shot('04b-cover-preview');
  reply = await applyIt(page, preview);
  v = await week();
  check(
    'Saturday day is fully staffed with Ben, Caleb and Rose',
    required(v, sat, 'day', 'CNA') === 3 && open(v) === 0,
  );
  await agree('Caleb booked');

  preview = await propose(page, 'Ben called out sick Saturday', 'Ben out');
  check(
    'Ben’s call-out keeps Maria’s PTO and proves the shortage from the roster',
    (preview?.text ?? '') ===
      'Ben Hall out sick Sat Dec 19 · 1 memory care CNA newly open · needs outside cover' &&
      (preview?.details.notes ?? []).some((n) =>
        n.startsWith(
          'Sat Dec 19 is short at least 1: 4 hold memory care; Ben and Maria are out; Caleb and Priya can cover at most 2 of the 3 certified posts.',
        ),
      ) &&
      JSON.stringify(preview?.details.fixes?.map((f) => f.label)) ===
        JSON.stringify(['Draft an outside-cover request']) &&
      (await page.locator('.position.leaving').count()) === 1,
    said(preview),
  );
  reply = await applyIt(page, preview);
  v = await week();
  check(
    'it takes only Ben off, and Maria is still on PTO',
    exactly(reply, [`-ben-hall ${sat} day CNA`, `away ben-hall ${sat} ${sat}`]) &&
      v.absences.some((a) => a.staffId === 'maria-garcia' && a.start === sat) &&
      open(v) === 1,
    said(reply),
  );
  check('the removed shift shows struck through', (await page.locator('.ghost:not(.proposed)').count()) > 0);
  await agree('Ben out');
  const told = await page.locator('.card').last().locator('.tell li').allInnerTexts();
  check(
    'the call-out tells Ben he is off, and nobody why',
    JSON.stringify(told) === JSON.stringify([`Ben H.: off ${formatDay(sat)}`]),
    told.join(' | '),
  );
  await page.locator('.card').last().getByRole('button', { name: 'Details' }).click();
  await page.locator('.card').last().getByRole('button', { name: 'Copy messages' }).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  check(
    'Copy messages puts the draft on the clipboard',
    copied.includes('To Ben Hall:\nHi Ben') && !/sick/i.test(copied),
    copied,
  );
  await shot('04-callout');

  head = (await week()).head;
  reply = await turn(page, 'Who can cover Saturday day CNA?');
  check(
    'asking who can cover changes nothing and counts who was ruled out',
    (await week()).head === head &&
      !reply?.change &&
      (reply?.text ?? '').startsWith(
        'For Sat Dec 19 day CNA · memory care: no direct cover (5 not certified for memory care, 3 already working that day, 1 out sick, 1 needs rest between shifts, 1 on PTO).',
      ),
    said(reply),
  );
  await shot('04c-shortage');

  head = (await week()).head;
  await page
    .locator('.history > div')
    .last()
    .getByRole('button', { name: 'Draft an outside-cover request' })
    .click();
  reply = await turn(page, () => page.keyboard.press('Enter'));
  check(
    'the escalation drafts a dated outside-cover request, and sends or books nothing',
    (await week()).head === head &&
      !reply?.change &&
      reply?.details.request?.text ===
        "Hi, Willow House needs one CNA with memory care certification on Sat Dec 19, day shift 7am-3pm (8 hours). Can you cover it? Please confirm who's coming." &&
      (await page
        .locator('.card', { hasText: 'Outside-cover request' })
        .getByRole('button', { name: 'Copy' })
        .count()) > 0,
    said(reply),
  );
  await shot('04d-outside-cover');

  reply = await turn(page, () => page.locator('form .undo').click());
  v = await week();
  check(
    'undo puts Ben back on Saturday and names it',
    shiftOf(v, 'Ben Hall', sat) === 'day' && (reply?.text ?? '').startsWith('Undid: Ben Hall out sick'),
    said(reply),
  );
  const benCards = page.locator('.card', { hasText: 'Ben H.: off' });
  check(
    'the undone change can no longer copy its messages',
    (await benCards.getByRole('button', { name: 'Copy messages' }).count()) === 0 &&
      (await benCards.getByRole('button', { name: 'Out of date' }).count()) > 0,
    (await benCards.locator('.tell button').allInnerTexts()).join(' | '),
  );
  const requestCard = page.locator('.card', { hasText: 'Outside-cover request' });
  check(
    'the outside-cover request retires once Ben is back',
    (await requestCard.getByRole('button', { name: 'Out of date' }).count()) > 0,
    (await requestCard.locator('button').allInnerTexts()).join(' | '),
  );
  await agree('undid the call-out');
  await shot('05-undo');

  await page.reload();
  await page.waitForSelector('.grid');
  const undo = await page.locator('form .undo').innerText();
  check('after a reload the transcript and undo target are back', undo.includes('Caleb agreed'), undo);
  reply = await turn(page, () => page.locator('form .undo').click());
  v = await week();
  check(
    'undo takes Caleb off and puts his no back',
    shiftOf(v, 'Caleb Reed', sat) === null &&
      (reply?.text ?? '').startsWith('Undid: Caleb agreed') &&
      exactly(reply, [`-caleb-reed ${sat} day CNA`, `offer caleb-reed ${sat} day CNA agreed->declined`]),
    said(reply),
  );
  await agree('undid the late yes');

  reply = await change(page, 'Weekends need 3 CNAs on day shift', 'rule');
  v = await week();
  check(
    'a weekly rule sets every weekend day to 3 CNAs, leaves this Saturday’s one-off alone and assigns nobody',
    required(v, sat, 'day', 'CNA') === 3 &&
      required(v, sun, 'day', 'CNA') === 3 &&
      exactly(reply, ['rule 6 day CNA 2->3', 'rule 7 day CNA 2->3']),
    said(reply),
  );
  await agree('rule');

  head = v.head;
  reply = await turn(page, "Who's working Friday evening?");
  check(
    'who is working is answered from the schedule',
    (await week()).head === head && /evening\n/.test(reply?.text ?? ''),
    said(reply),
  );

  const before = open(v);
  reply = await change(page, 'Take Leo off Thursday evening', 'replace');
  v = await week();
  check(
    'replace takes Leo off and one person fills his place',
    open(v) === before &&
      wrote(reply).length === 2 &&
      wrote(reply).includes(`-leo-scott ${thu} evening CNA`) &&
      wrote(reply).some((r) => r.startsWith('+') && r.endsWith(`${thu} evening CNA`)),
    said(reply),
  );

  // Wording the grammar doesn't cover goes to the model, and comes back as a preview like any other.
  preview = await propose(page, 'Kevin is under the weather Friday', 'paraphrase');
  check(
    'a paraphrase previews the call-out',
    rows(preview?.details.proposal?.diff).includes(`away kevin-tran ${fri} ${fri}`) &&
      rows(preview?.details.proposal?.diff).some((r) => r.startsWith(`-kevin-tran ${fri}`)),
    said(preview),
  );
  await shot('07-preview');
  await applyIt(page, preview);
  check(
    'the applied preview says so',
    (await page.locator('.decision.done').last().innerText()).trim() === 'Applied',
  );

  preview = await propose(page, 'Sam needs Friday off for a dentist appointment', 'second paraphrase');
  reply = await turn(page, () => page.locator('form .undo').click());
  head = (await week()).head;
  check(
    'undo takes back the applied call-out',
    (reply?.text ?? '').startsWith('Undid: Kevin Tran'),
    said(reply),
  );
  check(
    'once the schedule moves, the waiting preview offers to plan again',
    (await page.locator('.decision .apply').innerText()) === 'Plan again',
  );
  preview = await turn(page, () => page.locator('.decision .apply').click());
  check(
    'planning a stale preview again shows it, writing nothing',
    (await week()).head === head &&
      !preview?.change &&
      !!preview?.details.proposal &&
      /^The schedule changed since that preview/.test(preview?.text ?? ''),
    said(preview),
  );
  await shot('08-stale-preview');
  reply = await applyIt(page, preview);
  check('the fresh preview applies', wrote(reply).includes(`away sam-torres ${fri} ${fri}`), said(reply));

  // An inspector draft names its date, so moving to another week before sending can't move the booking.
  await page
    .locator('.row:has(> .shift.day) > .cell:nth-child(8) .position.empty[title^="CNA"]')
    .first()
    .click();
  const option = page.locator('.options li').first();
  const assignee = await option.locator('b').innerText();
  await option.getByRole('button').click();
  const drafted = await composer.inputValue();
  check(
    'an inspector draft names the date and lands in a focused composer',
    drafted.includes(formatDay(sun)) &&
      (await page.evaluate(() => document.activeElement?.tagName)) === 'TEXTAREA',
    drafted,
  );
  await page.getByRole('button', { name: 'Next week', exact: true }).click();
  await page.locator('.coverage b', { hasText: /^0 of / }).waitFor();
  const earlier = await page.locator('.card .line.open > div').allInnerTexts();
  check(
    'gaps from a week off screen read as history, with no fix to use',
    earlier.length > 0 &&
      earlier.every((t) => t.startsWith('Left open')) &&
      (await page.locator('.fixes').count()) === 0,
    earlier.join(' | '),
  );
  await composer.focus();
  reply = await change(page, () => page.keyboard.press('Enter'), 'inspector draft');
  v = await week();
  const assigneeId = v.staff.find((s) => s.name === assignee)?.id ?? assignee;
  check(
    'sent from next week, it books the date it was drafted for',
    exactly(reply, [`+${assigneeId} ${sun} day CNA`]) &&
      (await page.locator('.date b').first().innerText()) === String(Number(first.week.slice(8))),
    said(reply),
  );

  reply = await turn(page, 'Fill last week');
  check(
    'a past week is a read-only record',
    (await week()).head === v.head &&
      !reply?.change &&
      !reply?.details.proposal &&
      /are past, so they stay as worked/.test(reply?.text ?? ''),
    said(reply),
  );

  await page.getByRole('button', { name: 'Next week', exact: true }).click();
  await page.locator('.coverage b', { hasText: /^0 of / }).waitFor();
  reply = await change(page, 'Fill all open shifts', 'next week fill');
  const next = await week(addDays(first.week, 7));
  const added = wrote(reply);
  check(
    'the empty draft week fills from one message, adding only',
    added.length > 0 && added.every((row) => row.startsWith('+')) && open(next) < 63 - added.length + 5,
    said(reply),
  );
  const fillTell = await page.locator('.card').last().locator('.tell li').allInnerTexts();
  check(
    'a fill of the empty week tells everyone in one line',
    fillTell.length === 1 && /^\d+ people have new shifts next week$/.test(fillTell[0] ?? ''),
    fillTell.join(' | '),
  );
  const fillCard = page.locator('.card').last();
  const more = await fillCard.locator('.more').innerText();
  check(
    'routine picks show three at a time, with a count of all of them',
    (await fillCard.locator('.picks .line').count()) === 3 && more === `Show all ${added.length} picks`,
    more,
  );
  await shot('09-next-week');

  const otherTab = await openPage(1440, 900);
  reply = await turn(page, 'Maria is out next Saturday');
  const choices = reply?.details.choices ?? [];
  // The grammar offers the Saturday on screen first; a model asks in its own words and order, maybe without choices.
  const pick = choices.find(
    (c) => c.message.includes(formatDay(nextSat).slice(4)) || c.message.includes(nextSat),
  );
  check(
    keyed ? '"next Saturday" asks which' : '"next Saturday" asks which, with both dates as drafts',
    !reply?.change &&
      !reply?.details.proposal &&
      (reply?.text ?? '').includes('?') &&
      (keyed || (choices.length === 2 && pick === choices[0])),
    said(reply),
  );
  const answer = pick?.message ?? `Maria is out ${formatDay(nextSat)}`;
  head = (await week()).head;
  if (pick) {
    await page.locator('.choice', { hasText: pick.label }).last().click();
    check(
      'a choice drafts its message into the composer without sending it',
      (await composer.inputValue()) === pick.message && (await week()).head === head,
    );
  }
  reply = await change(page, pick ? () => page.keyboard.press('Enter') : answer, 'next Saturday');
  check(
    'applying the Saturday on screen logs leave on that date only',
    wrote(reply).includes(`away maria-garcia ${nextSat} ${nextSat}`),
    said(reply),
  );

  head = (await week()).head;
  reply = await turn(otherTab, 'Fill all open shifts');
  check(
    'a tab that missed a change is refused, then shows the turns it missed',
    (await week()).head === head &&
      !reply?.change &&
      (await otherTab.locator('.history .user').allInnerTexts()).includes(answer),
    said(reply),
  );

  // A server error and a dropped connection read differently, and both put the message back.
  const logged = errors.length;
  for (const [label, failure, says] of [
    [
      'a server error',
      (r: Route) => r.fulfill({ status: 500 }),
      /^The server ran into an error \(500\), so nothing changed\./,
    ],
    ['a dropped connection', (r: Route) => r.abort(), /^Couldn’t reach the server\./],
  ] as const) {
    await otherTab.route('**/api/chat', failure, { times: 1 });
    await otherTab.getByLabel('Message the schedule assistant').fill('Fill Saturday');
    await otherTab.keyboard.press('Enter');
    await otherTab.waitForSelector('.working', { state: 'detached' });
    const text = await otherTab.locator('.reply p').last().innerText();
    check(
      `${label} says so and puts the message back`,
      says.test(text) &&
        (await otherTab.getByLabel('Message the schedule assistant').inputValue()) === 'Fill Saturday',
      text,
    );
  }
  // The browser logs the failed requests this forced.
  errors.splice(logged);

  const phone = await openPage(390, 844);
  const scroll = () => phone.evaluate(() => document.documentElement.scrollWidth);
  check('phone: no sideways scroll on the week', (await scroll()) === 390);
  await shot('10-phone-week', phone);
  await phone.getByRole('button', { name: formatDay(sun) }).click();
  await phone.locator('.cell.selected .position').first().click();
  await phone.waitForSelector('.drawer[open] details');
  check('phone: the inspector opens as a sheet', (await scroll()) === 390);
  await shot('11-phone-inspector', phone);
  await phone.keyboard.press('Escape');
  await phone.getByRole('button', { name: 'Chat', exact: true }).click();
  check('phone: no sideways scroll in the chat', (await scroll()) === 390);
  await shot('12-phone-chat', phone);

  check('no console errors', errors.length === 0, errors.join(' | '));
} finally {
  await browser.close();
  server.kill('SIGTERM');
  stand_in?.close();
}

console.log(failures.length ? `\n${failures.length} failed` : '\nAll checks passed');
process.exitCode = failures.length ? 1 : 0;
