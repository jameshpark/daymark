import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright';
import type { ScheduleView, TranscriptView } from '../src/domain/api';
import { addDays, formatDay } from '../src/domain/dates';

/**
 * The README tour and every kind of chat message, driven in a headless browser
 * against a fresh copy of the demo, at desktop and phone widths. Each step is
 * checked against the schedule API, not the reply. Screenshots go to the folder
 * given (default data/proof). Chat mode comes from the environment, as for `npm run dev`.
 *
 *   npx playwright install chromium-headless-shell   (once)
 *   npm run proof
 */

const out = process.argv[2] ?? 'data/proof';
const port = Number(process.env.PORT ?? 4029);
const base = `http://127.0.0.1:${port}`;
mkdirSync(out, { recursive: true });

const server = spawn(process.execPath, ['--import', 'tsx', 'src/server/main.ts'], {
  env: {
    ...process.env,
    PORT: String(port),
    DB_PATH: join(mkdtempSync(join(tmpdir(), 'daymark-')), 'db.sqlite'),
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
const isOut = (v: ScheduleView, name: string, date: string) => {
  const id = v.staff.find((s) => s.name === name)?.id;
  return v.absences.some((a) => a.staffId === id && a.start <= date && date <= a.end);
};
const required = (v: ScheduleView, date: string, shift: string, role: string) =>
  v.cells
    .filter((c) => c.date === date && c.shift === shift && c.role === role)
    .reduce((n, c) => n + c.assigned.length - c.over + c.openSkilled + c.openGeneral, 0);

const { mode } = await get<TranscriptView>('/api/chat');
console.log(`Chat: ${mode.label}`);
const errors: string[] = [];
const browser = await chromium.launch();

async function openPage(width: number, height: number): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height } });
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
  return reply?.text ?? '';
}

try {
  const page = await openPage(1440, 900);
  const first = await week();
  const [tue, sat, sun] = [1, 5, 6].map((d) => addDays(first.week, d)) as [string, string, string];
  const ring = () => page.locator('.coverage b').innerText();
  const shot = (name: string) => page.screenshot({ path: join(out, `${name}.png`) });

  check('first load: 60 of 63 filled, 3 open', (await ring()) === '60 of 63 filled' && open(first) === 3);
  await shot('01-first-load');

  let reply = await turn(page, () => page.getByRole('button', { name: 'Fill all open shifts' }).click());
  let v = await week();
  check('fill leaves one open post and offers a fix', open(v) === 1 && /One fix: /.test(reply), reply);
  await shot('02-fill');

  await page.getByRole('button', { name: 'Use this fix' }).last().click();
  const command = await page.getByLabel('Message the schedule assistant').inputValue();
  check(
    'the fix drafts a command without sending it',
    command.startsWith('Move ') && (await week()).head === v.head,
  );
  reply = await turn(page, command);
  v = await week();
  check('sending the fix closes the last gap', open(v) === 0 && (await ring()) === '63 of 63 filled', reply);
  await shot('03-fix');

  let head = v.head;
  reply = await turn(page, 'Can Lily cover for Maria on Saturday?');
  check('a question changes nothing', (await week()).head === head && reply.startsWith('No: Lily'), reply);

  reply = await turn(page, 'Maria called out sick Saturday');
  v = await week();
  check(
    'call-out: Maria is away Saturday and off her shift, someone covers it',
    isOut(v, 'Maria Garcia', sat) && !shiftOf(v, 'Maria Garcia', sat) && open(v) === 0,
    reply,
  );
  check('the removed shift shows struck through', (await page.locator('.ghost').count()) > 0);
  await shot('04-callout');

  reply = await turn(page, 'Swap Jordan and Priya on Tuesday');
  v = await week();
  check(
    'swap trades their Tuesday shifts',
    shiftOf(v, 'Jordan Park', tue) === 'evening' && shiftOf(v, 'Priya Rao', tue) === 'day',
    reply,
  );

  reply = await turn(page, () => page.locator('form .undo').click());
  v = await week();
  check(
    'undo puts the swap back and names it',
    shiftOf(v, 'Jordan Park', tue) === 'day' && reply.startsWith('Undid: Swapped Jordan'),
    reply,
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
    'a coverage rule sets the weekend day CNA total to 3',
    required(v, sat, 'day', 'CNA') === 3 && required(v, sun, 'day', 'CNA') === 3,
    reply,
  );

  head = v.head;
  reply = await turn(page, "Who's working Friday evening?");
  check(
    'who is working is answered from the schedule',
    (await week()).head === head && /evening\n/.test(reply),
    reply,
  );

  const before = open(v);
  reply = await turn(page, 'Take Leo off Tuesday evening');
  v = await week();
  check(
    'replace takes Leo off and fills his place',
    !shiftOf(v, 'Leo Scott', tue) && open(v) === before,
    reply,
  );

  reply = await turn(page, 'Fill last week');
  check('a closed week is refused', (await week()).head === v.head && /closed/.test(reply), reply);

  await page.getByRole('button', { name: 'Next week' }).click();
  await page.locator('.coverage b', { hasText: /^0 of / }).waitFor();
  reply = await turn(page, 'Fill all open shifts');
  const next = await week(addDays(first.week, 7));
  check('the empty draft week fills from one message', open(next) < 10, reply);
  await shot('06-next-week');

  const phone = await openPage(390, 844);
  const scroll = () => phone.evaluate(() => document.documentElement.scrollWidth);
  check('phone: no sideways scroll on the week', (await scroll()) === 390);
  await phone.screenshot({ path: join(out, '07-phone-week.png') });
  await phone.getByRole('button', { name: formatDay(sun) }).click();
  await phone.locator('.cell.selected .position').first().click();
  await phone.waitForSelector('.drawer[open] details');
  check('phone: the inspector opens as a sheet', (await scroll()) === 390);
  await phone.screenshot({ path: join(out, '08-phone-inspector.png') });
  await phone.keyboard.press('Escape');
  await phone.getByRole('button', { name: 'Chat' }).click();
  check('phone: no sideways scroll in the chat', (await scroll()) === 390);
  await phone.screenshot({ path: join(out, '09-phone-chat.png') });

  check('no console errors', errors.length === 0, errors.join(' | '));
} finally {
  await browser.close();
  server.kill('SIGTERM');
}

console.log(failures.length ? `\n${failures.length} failed` : '\nAll checks passed');
process.exitCode = failures.length ? 1 : 0;
