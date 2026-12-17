import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page, type Route } from 'playwright';
import type { Diff, MessageView, ScheduleView, TranscriptView } from '../src/domain/api';
import { addDays, formatDay } from '../src/domain/dates';

/**
 * The README tour and every kind of chat message, driven in a headless browser
 * against a fresh copy of the demo, at desktop and phone widths. Each step is
 * checked against the schedule API and the exact rows its change wrote, not the reply. Screenshots go to the folder
 * given (default data/proof). Chat mode comes from the environment, as for `npm run dev`; with no
 * API key, a scripted stand-in for the model answers the two paraphrases, so previews and Apply
 * are checked either way.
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
      const request = JSON.parse(body) as { messages: { role: string; content: unknown }[] };
      // The newest message comes last; earlier ones are listed above it.
      const said =
        JSON.stringify(request.messages.at(-1)?.content ?? '')
          .split('New message:')
          .at(-1) ?? '';
      const friday = /Fri = (\d{4}-\d{2}-\d{2})/.exec(JSON.stringify(request.messages))?.[1] ?? '';
      const hit = Object.entries(PARAPHRASES).find(([text]) => said.includes(text))?.[1];
      const call = hit
        ? { name: hit.name, arguments: JSON.stringify(hit.input).replace('__FRI__', friday) }
        : { name: 'ask', arguments: JSON.stringify({ question: "I didn't catch that." }) };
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
/** Every row of a diff, as sorted lines: "+id date shift role", "-…", "away id start end", "rule …". */
const rows = (d: Diff | undefined) =>
  d
    ? [
        ...d.added.map((a) => `+${a.staffId} ${a.date} ${a.shift} ${a.role}`),
        ...d.removed.map((a) => `-${a.staffId} ${a.date} ${a.shift} ${a.role}`),
        ...d.absencesAdded.map((a) => `away ${a.staffId} ${a.start} ${a.end}`),
        ...d.rules.map((r) => `rule ${r.weekday} ${r.shift} ${r.role} ${r.before.total}->${r.after.total}`),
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
  const [tue, thu, fri, sat, sun, nextSat] = [1, 3, 4, 5, 6, 12].map((d) => addDays(first.week, d)) as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const ring = () => page.locator('.coverage b').innerText();
  // Tiles and replies fade in, so a screenshot waits for every animation that ends.
  const settled = (p: Page) =>
    p.evaluate(() =>
      Promise.all(
        document
          .getAnimations()
          .filter((a) => a.effect?.getTiming().iterations !== Infinity)
          .map((a) => a.finished),
      ),
    );
  const shot = async (name: string, on = page) => {
    await settled(on);
    await on.screenshot({ path: join(out, `${name}.png`) });
  };
  const composer = page.getByLabel('Message the schedule assistant');
  /** The grid, the ring and the no-backup marks say what the schedule API says. */
  const agree = async (step: string) => {
    const v = await week();
    const status = await page.locator('.coverage').innerText();
    const empty = await page.locator('.grid .position.empty').count();
    const thin = await page.locator('.grid .position.thin').count();
    const backups = v.cells.reduce((n, c) => n + c.noBackup.length, 0);
    check(
      `  ${step}: the grid, the ring and the schedule agree`,
      empty === open(v) && thin === backups && status.includes(open(v) ? `${open(v)} open` : 'Fully staffed'),
      `grid ${empty} open, ${thin} thin; schedule ${open(v)} open, ${backups} thin; ${status}`,
    );
  };

  check('first load: 60 of 63 filled, 3 open', (await ring()) === '60 of 63 filled' && open(first) === 3);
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
    'at 1280x720 the fill preview reads "Fills 2 shifts · 1 RN still open · 3 people to ask · 1 possible move" with Apply in view',
    (preview?.text ?? '').startsWith(
      'Fills 2 shifts · 1 RN still open · 3 people to ask · 1 possible move',
    ) &&
      !!box &&
      box.y >= 0 &&
      box.y + box.height <= 720,
    `${preview?.text} ${JSON.stringify(box)}`,
  );
  await shot('02-fill-preview-1280');
  await page.setViewportSize({ width: 1440, height: 900 });
  const card = page.locator('.card.preview');
  check(
    'the preview shows proposed tiles, the gap it would leave and its fixes, and holds the messages',
    (await page.locator('.grid .proposed').count()) === 2 &&
      (await card.innerText()).includes('Would stay open') &&
      (await card.locator('.fixes li').count()) === 4 &&
      (await card.locator('.fixes button').count()) === 0 &&
      (await card.locator('.tell button').isDisabled()),
    await card.innerText(),
  );
  await shot('02-fill-preview');

  let reply = await applyIt(page, preview);
  let v = await week();
  const fixes = page.locator('.fixes li');
  check(
    'fill writes exactly the two posts it can and lists who to ask before the move',
    open(v) === 1 &&
      exactly(reply, [`+anika-patel ${fri} evening LPN`, `+hannah-schmidt ${thu} day CNA`]) &&
      (await fixes.count()) === 4 &&
      (await fixes.first().innerText()).startsWith('Ask Nina Shah') &&
      (await fixes.last().innerText()).startsWith('Move Owen'),
    said(reply),
  );
  await agree('filled');
  await shot('02-fill');

  await page.locator('.fixes button').first().click();
  const command = await composer.inputValue();
  check(
    'the first option drafts what Nina agreed to, without sending it',
    command === `Nina Shah agreed to work ${formatDay(sun)} day RN` && (await week()).head === v.head,
    command,
  );
  reply = await change(page, command, 'Nina agreed');
  v = await week();
  check(
    'applying it books Nina past their usual days, nothing else',
    open(v) === 0 && (await ring()) === '63 of 63 filled' && exactly(reply, [`+nina-shah ${sun} day RN`]),
    said(reply),
  );
  check('the options are no longer offered', (await page.locator('.fixes').count()) === 0);
  const summary = await page.locator('.coverage b + span').innerText();
  check(
    'the week reads fully staffed with one post nobody else could take',
    summary.includes('Fully staffed') &&
      summary.includes('1 with no backup') &&
      (await page.locator('.position.thin').count()) === 1,
    summary,
  );
  await agree('Nina booked');
  const tell = await page.locator('.card .tell li').last().innerText();
  check('the card says who to tell', tell === `Nina S.: new shift ${formatDay(sun)} day 7a-3p`, tell);
  await shot('03-agreed');
  await page.locator('.position.thin').click();
  await page.waitForSelector('.drawer[open] details');
  const note = await page.locator('.drawer .note').first().innerText();
  check(
    'the inspector says nobody else could take it without asking',
    note === 'No direct cover: nobody else could take this without asking.',
    note,
  );
  await shot('03b-no-backup');
  await page.keyboard.press('Escape');

  // A manager decision: a cover who can't take it, an ask, a no, and a yes that lands after another change.
  let head = v.head;
  reply = await turn(page, 'Can Lily cover for Maria on Saturday?');
  check(
    'a question changes nothing',
    (await week()).head === head && !reply?.change && (reply?.text ?? '').startsWith('No: Lily'),
    said(reply),
  );
  reply = await turn(page, 'Maria called out sick Saturday, Lily covers');
  check(
    'a cover who isn’t eligible is refused with who could take it, and nothing changes',
    (await week()).head === head &&
      !reply?.change &&
      !reply?.details.proposal &&
      /Caleb Reed or Ben Hall could take/.test(reply?.text ?? ''),
    said(reply),
  );
  reply = await turn(page, 'Ask Caleb to cover for Maria Saturday');
  const ask = await page.locator('.card').last().innerText();
  check(
    'asking Caleb drafts a message and books nothing',
    (await week()).head === head &&
      !reply?.details.proposal &&
      reply?.details.outreach?.to === 'Caleb Reed' &&
      ask.includes('Hi Caleb') &&
      ask.includes('nothing is sent'),
    ask,
  );
  await shot('04-ask');
  reply = await turn(page, 'Caleb said no');
  check(
    'his no books nothing and points to who else could',
    (await week()).head === head &&
      /Nothing is booked/.test(reply?.text ?? '') &&
      reply?.details.suggestion?.message === `Ask Ben Hall to cover for Maria Garcia ${formatDay(sat)} day`,
    said(reply),
  );
  reply = await turn(page, 'Ask Ben to cover for Maria Saturday');
  const yes = reply?.details.suggestion?.message ?? '';
  check(
    'asking Ben offers his yes as a draft',
    yes === `Ben Hall agreed to work ${formatDay(sat)} day CNA` &&
      (await page.getByRole('button', { name: 'Ben agreed' }).count()) === 1,
    yes,
  );
  await agree('asked');

  // Something unrelated lands first: cancelled once, then applied.
  await propose(page, 'Swap Jordan and Priya on Tuesday', 'swap');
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
  reply = await change(page, 'Swap Jordan and Priya on Tuesday', 'swap');
  check(
    'swap trades their Tuesday shifts and nothing else',
    exactly(reply, [
      `-jordan-park ${tue} day CNA`,
      `+jordan-park ${tue} evening CNA`,
      `-priya-rao ${tue} evening CNA`,
      `+priya-rao ${tue} day CNA`,
    ]),
    said(reply),
  );

  head = (await week()).head;
  preview = await propose(page, yes, 'Ben’s yes');
  // Ben was asked to cover Maria's shift, so his yes hands it over; nobody logged her out.
  const cover = [`-maria-garcia ${sat} day CNA`, `+ben-hall ${sat} day CNA`];
  check(
    'Ben’s yes is planned at the current schedule and shows on the week before anything moves',
    preview?.details.proposal?.head === head &&
      JSON.stringify(rows(preview.details.proposal.diff)) === JSON.stringify([...cover].sort()) &&
      shiftOf(await week(), 'Maria Garcia', sat) === 'day' &&
      (await page.locator('.grid .proposed').count()) > 0 &&
      (await page.locator('.position.leaving').count()) === 1,
    said(preview),
  );
  await agree('Ben previewed');
  await shot('04b-cover-preview');
  reply = await applyIt(page, preview);
  check('Ben takes Maria’s Saturday', exactly(reply, cover), said(reply));
  check('the removed shift shows struck through', (await page.locator('.ghost:not(.proposed)').count()) > 0);
  await agree('Ben applied');
  const told = await page.locator('.card').last().locator('.tell li').allInnerTexts();
  check(
    'the cover tells Maria they are covered and Ben their new shift, and nobody why',
    JSON.stringify(told.sort()) ===
      JSON.stringify([
        `Ben H.: new shift ${formatDay(sat)} day 7a-3p`,
        `Maria G.: off ${formatDay(sat)}, covered`,
      ]),
    told.join(' | '),
  );
  await page.locator('.card').last().getByRole('button', { name: 'Copy messages' }).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  check(
    'Copy messages puts both drafts on the clipboard',
    copied.includes('To Maria Garcia:\nHi Maria') &&
      copied.includes('To Ben Hall:\nHi Ben') &&
      !/sick/i.test(copied),
    copied,
  );
  await shot('04-callout');

  reply = await turn(page, () => page.locator('form .undo').click());
  v = await week();
  check(
    'undo puts Maria back on Saturday and names it',
    shiftOf(v, 'Maria Garcia', sat) === 'day' && (reply?.text ?? '').startsWith('Undid: Ben took Maria'),
    said(reply),
  );
  const benCards = page.locator('.card', { hasText: 'Ben H.: new shift' });
  check(
    'the undone change can no longer copy its messages',
    (await benCards.getByRole('button', { name: 'Copy messages' }).count()) === 0 &&
      (await benCards.getByRole('button', { name: 'Out of date' }).count()) > 0,
    (await benCards.locator('.tell button').allInnerTexts()).join(' | '),
  );
  await agree('undid the cover');
  await shot('05-undo');

  await page.reload();
  await page.waitForSelector('.grid');
  const undo = await page.locator('form .undo').innerText();
  check('after a reload the transcript and undo target are back', undo.includes('Swapped Jordan'), undo);
  reply = await turn(page, () => page.locator('form .undo').click());
  v = await week();
  check(
    'undo puts the swap back and names it',
    shiftOf(v, 'Jordan Park', tue) === 'day' &&
      shiftOf(v, 'Priya Rao', tue) === 'evening' &&
      (reply?.text ?? '').startsWith('Undid: Swapped Jordan'),
    said(reply),
  );
  await agree('undid the swap');

  reply = await change(page, 'Weekends need 3 CNAs on day shift', 'rule');
  v = await week();
  check(
    'a coverage rule sets the weekend day CNA total to 3 and assigns nobody',
    required(v, sat, 'day', 'CNA') === 3 &&
      required(v, sun, 'day', 'CNA') === 3 &&
      exactly(reply, ['rule 6 day CNA 2->3', 'rule 7 day CNA 2->3']),
    said(reply),
  );
  const ruleLine = await page.locator('.card .line.rule > div').last().innerText();
  check(
    'the rule line reads as staffing counts',
    ['Sat', 'Sun'].some((d) =>
      ruleLine.startsWith(
        `${d} day from ${formatDay(addDays(first.week, 2))}: 2 CNAs, 1 memory care → 3 CNAs, 1 memory care`,
      ),
    ),
    ruleLine,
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
      rows(preview?.details.proposal?.diff).includes(`-kevin-tran ${fri} night CNA`),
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
    .locator('.row:has(> .shift.day) > .cell:nth-child(7) .position.empty[title^="CNA"]')
    .first()
    .click();
  const option = page.locator('.options li').first();
  const assignee = await option.locator('b').innerText();
  await option.getByRole('button').click();
  const drafted = await composer.inputValue();
  check(
    'an inspector draft names the date and lands in a focused composer',
    drafted.includes(formatDay(sat)) &&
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
    exactly(reply, [`+${assigneeId} ${sat} day CNA`]) &&
      (await page.locator('.date b').first().innerText()) === String(Number(first.week.slice(8))),
    said(reply),
  );

  reply = await turn(page, 'Fill last week');
  check(
    'a closed week is refused',
    (await week()).head === v.head &&
      !reply?.change &&
      !reply?.details.proposal &&
      /closed/.test(reply?.text ?? ''),
    said(reply),
  );

  await page.getByRole('button', { name: 'Next week', exact: true }).click();
  await page.locator('.coverage b', { hasText: /^0 of / }).waitFor();
  reply = await change(page, 'Fill all open shifts', 'next week fill');
  const next = await week(addDays(first.week, 7));
  const added = wrote(reply);
  check(
    'the empty draft week fills completely from one message, adding only',
    open(next) === 0 && added.length > 0 && added.every((row) => row.startsWith('+')),
    said(reply),
  );
  const fillTell = await page.locator('.card').last().locator('.tell li').allInnerTexts();
  check(
    'a fill of the empty week tells everyone in one line',
    fillTell.length === 1 && /^\d+ people have new shifts next week$/.test(fillTell[0] ?? ''),
    fillTell.join(' | '),
  );
  await shot('09-next-week');

  const otherTab = await openPage(1440, 900);
  reply = await turn(page, 'Maria is out next Saturday');
  const choices = reply?.details.choices ?? [];
  check(
    '"next Saturday" asks which, with both dates as drafts',
    !reply?.change && !reply?.details.proposal && choices.length === 2 && (reply?.text ?? '').includes('?'),
    said(reply),
  );
  head = (await week()).head;
  await page.locator('.choice').first().click();
  check(
    'a choice drafts its message into the composer without sending it',
    (await composer.inputValue()) === choices[0]?.message && (await week()).head === head,
  );
  reply = await change(page, () => page.keyboard.press('Enter'), 'next Saturday');
  check(
    'applying the first draft (the Saturday on screen) logs leave on that date only',
    exactly(reply, [`away maria-garcia ${nextSat} ${nextSat}`]),
    said(reply),
  );

  head = (await week()).head;
  reply = await turn(otherTab, 'Fill all open shifts');
  check(
    'a tab that missed a change is refused, then shows the turns it missed',
    (await week()).head === head &&
      !reply?.change &&
      (await otherTab.locator('.history .user').allInnerTexts()).includes(choices[0]?.message ?? ''),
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
