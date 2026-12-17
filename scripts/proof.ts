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
  const shot = (name: string) => page.screenshot({ path: join(out, `${name}.png`) });

  check('first load: 60 of 63 filled, 3 open', (await ring()) === '60 of 63 filled' && open(first) === 3);
  await shot('01-first-load');

  let reply = await turn(page, () => page.getByRole('button', { name: 'Fill all open shifts' }).click());
  let v = await week();
  const fixes = page.locator('.fixes li');
  check(
    'fill writes exactly the two posts it can and lists who to ask before the move',
    open(v) === 1 &&
      /Ways to close it, fewest people first:$/.test(reply?.text ?? '') &&
      exactly(reply, [`+anika-patel ${fri} evening LPN`, `+hannah-schmidt ${thu} day CNA`]) &&
      (await fixes.count()) === 4 &&
      (await fixes.first().innerText()).startsWith('Ask Nina Shah') &&
      (await fixes.last().innerText()).startsWith('Move Owen'),
    said(reply),
  );
  await shot('02-fill');

  await page.locator('.fixes button').first().click();
  const command = await page.getByLabel('Message the schedule assistant').inputValue();
  check(
    'the first option drafts what Nina agreed to, without sending it',
    command === `Nina Shah agreed to work ${formatDay(sun)} day RN` && (await week()).head === v.head,
    command,
  );
  reply = await turn(page, command);
  v = await week();
  check(
    'sending it books Nina past their usual days, nothing else',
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

  let head = v.head;
  reply = await turn(page, 'Can Lily cover for Maria on Saturday?');
  check(
    'a question changes nothing',
    (await week()).head === head && !reply?.change && (reply?.text ?? '').startsWith('No: Lily'),
    said(reply),
  );

  reply = await turn(page, 'Maria called out sick Saturday');
  v = await week();
  check(
    'call-out: Maria is away Saturday and off her shift, one certified cover takes it',
    open(v) === 0 &&
      exactly(reply, [
        `away maria-garcia ${sat} ${sat}`,
        `-maria-garcia ${sat} day CNA`,
        `+caleb-reed ${sat} day CNA`,
      ]),
    said(reply),
  );
  check('the removed shift shows struck through', (await page.locator('.ghost').count()) > 0);
  const told = await page.locator('.card').last().locator('.tell li').allInnerTexts();
  check(
    'the call-out tells Maria they are covered and Caleb their new shift, and nobody why',
    JSON.stringify(told.sort()) ===
      JSON.stringify([
        `Caleb R.: new shift ${formatDay(sat)} day 7a-3p`,
        `Maria G.: off ${formatDay(sat)}, covered`,
      ]),
    told.join(' | '),
  );
  await page.locator('.card').last().getByRole('button', { name: 'Copy messages' }).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  check(
    'Copy messages puts both drafts on the clipboard',
    copied.includes('To Maria Garcia:\nHi Maria') &&
      copied.includes('To Caleb Reed:\nHi Caleb') &&
      !/sick/i.test(copied),
    copied,
  );
  await shot('04-callout');

  reply = await turn(page, 'Swap Jordan and Priya on Tuesday');
  v = await week();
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

  reply = await turn(page, () => page.locator('form .undo').click());
  v = await week();
  check(
    'undo puts the swap back and names it',
    shiftOf(v, 'Jordan Park', tue) === 'day' &&
      shiftOf(v, 'Priya Rao', tue) === 'evening' &&
      (reply?.text ?? '').startsWith('Undid: Swapped Jordan'),
    said(reply),
  );
  await shot('05-undo');

  await page.reload();
  await page.waitForSelector('.grid');
  const undo = await page.locator('form .undo').innerText();
  check(
    'after a reload the transcript and undo target are back',
    undo.includes('Maria Garcia out sick'),
    undo,
  );

  reply = await turn(page, 'Weekends need 3 CNAs on day shift');
  v = await week();
  check(
    'a coverage rule sets the weekend day CNA total to 3 and assigns nobody',
    required(v, sat, 'day', 'CNA') === 3 &&
      required(v, sun, 'day', 'CNA') === 3 &&
      exactly(reply, ['rule 6 day CNA 2->3', 'rule 7 day CNA 2->3']),
    said(reply),
  );
  const ruleLine = await page.locator('.card .line.rule > div').first().innerText();
  check(
    'the rule line reads as staffing counts',
    ruleLine === 'Sat day: 2 CNAs, 1 memory care → 3 CNAs, 1 memory care',
    ruleLine,
  );

  head = v.head;
  reply = await turn(page, "Who's working Friday evening?");
  check(
    'who is working is answered from the schedule',
    (await week()).head === head && /evening\n/.test(reply?.text ?? ''),
    said(reply),
  );

  const before = open(v);
  reply = await turn(page, 'Take Leo off Tuesday evening');
  v = await week();
  check(
    'replace takes Leo off and one person fills his place',
    open(v) === before && exactly(reply, [`-leo-scott ${tue} evening CNA`, `+rose-baker ${tue} evening CNA`]),
    said(reply),
  );

  // Wording the grammar doesn't cover goes to the model, and comes back as a preview to apply.
  head = v.head;
  const undoBefore = v.undo?.id ?? null;
  reply = await turn(page, 'Kevin is under the weather Friday');
  v = await week();
  const shown = reply?.details.proposal;
  check(
    'a paraphrase previews the call-out and changes nothing yet',
    v.head === head &&
      (v.undo?.id ?? null) === undoBefore &&
      !reply?.change &&
      shown?.applied === null &&
      rows(shown.diff).includes(`away kevin-tran ${fri} ${fri}`) &&
      rows(shown.diff).includes(`-kevin-tran ${fri} night CNA`) &&
      (await page.locator('.card.preview .status').last().innerText()) === 'Not applied yet',
    said(reply),
  );
  await shot('07-preview');
  reply = await turn(page, () => page.locator('.card.preview .apply').last().click());
  v = await week();
  check(
    'Apply writes exactly the previewed rows and becomes the undo target',
    v.head === head + 1 &&
      v.undo?.id === v.head &&
      shown !== undefined &&
      JSON.stringify(wrote(reply)) === JSON.stringify(rows(shown.diff)),
    said(reply),
  );
  check(
    'the applied preview says so and offers no second Apply',
    (await page.locator('.card.preview .status').last().innerText()).trim() === 'Applied' &&
      (await page.locator('.card.preview .apply').count()) === 0,
  );

  reply = await turn(page, 'Sam needs Friday off for a dentist appointment');
  const stalePreview = reply?.details.proposal;
  check('a second paraphrase previews', !!stalePreview && !reply?.change, said(reply));
  reply = await turn(page, () => page.locator('form .undo').click());
  head = (await week()).head;
  check(
    'undo takes back the applied call-out',
    (reply?.text ?? '').startsWith('Undid: Kevin Tran'),
    said(reply),
  );
  check(
    'once the schedule moves, the older preview says it has changed',
    (await page.locator('.card.preview .apply').last().innerText()) === 'Check again',
  );
  reply = await turn(page, () => page.locator('.card.preview .apply').last().click());
  check(
    'applying a stale preview plans it again and shows it, writing nothing',
    (await week()).head === head &&
      !reply?.change &&
      !!reply?.details.proposal &&
      /^The schedule changed since that preview/.test(reply?.text ?? ''),
    said(reply),
  );
  await shot('08-stale-preview');
  reply = await turn(page, () => page.locator('.card.preview .apply').last().click());
  v = await week();
  check(
    'the fresh preview applies',
    v.head === head + 1 && wrote(reply).includes(`away sam-torres ${fri} ${fri}`),
    said(reply),
  );

  // An inspector draft names its date, so moving to another week before sending can't move the booking.
  await page
    .locator('.row:has(> .shift.day) > .cell:nth-child(7) .position.empty[title^="CNA"]')
    .first()
    .click();
  const option = page.locator('.options li').first();
  const assignee = await option.locator('b').innerText();
  await option.getByRole('button').click();
  const drafted = await page.getByLabel('Message the schedule assistant').inputValue();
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
  await page.getByLabel('Message the schedule assistant').focus();
  reply = await turn(page, () => page.keyboard.press('Enter'));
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
    (await week()).head === v.head && !reply?.change && /closed/.test(reply?.text ?? ''),
    said(reply),
  );

  await page.getByRole('button', { name: 'Next week', exact: true }).click();
  await page.locator('.coverage b', { hasText: /^0 of / }).waitFor();
  reply = await turn(page, 'Fill all open shifts');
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
    !reply?.change && choices.length === 2 && (reply?.text ?? '').includes('?'),
    said(reply),
  );
  head = (await week()).head;
  await page.locator('.choice').first().click();
  check(
    'a choice drafts its message into the composer without sending it',
    (await page.getByLabel('Message the schedule assistant').inputValue()) === choices[0]?.message &&
      (await week()).head === head,
  );
  reply = await turn(page, () => page.keyboard.press('Enter'));
  check(
    'sending the first draft (the Saturday on screen) logs leave on that date only',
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
  await phone.screenshot({ path: join(out, '10-phone-week.png') });
  await phone.getByRole('button', { name: formatDay(sun) }).click();
  await phone.locator('.cell.selected .position').first().click();
  await phone.waitForSelector('.drawer[open] details');
  check('phone: the inspector opens as a sheet', (await scroll()) === 390);
  await phone.screenshot({ path: join(out, '11-phone-inspector.png') });
  await phone.keyboard.press('Escape');
  await phone.getByRole('button', { name: 'Chat', exact: true }).click();
  check('phone: no sideways scroll in the chat', (await scroll()) === 390);
  await phone.screenshot({ path: join(out, '12-phone-chat.png') });

  check('no console errors', errors.length === 0, errors.join(' | '));
} finally {
  await browser.close();
  server.kill('SIGTERM');
  stand_in?.close();
}

console.log(failures.length ? `\n${failures.length} failed` : '\nAll checks passed');
process.exitCode = failures.length ? 1 : 0;
