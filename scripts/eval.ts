import { weekDates } from '../src/domain/dates';
import type { World } from '../src/domain/model';
import { openPosts } from '../src/scheduler/coverage';
import { createChat, respond } from '../src/server/chat';
import { chatConfig } from '../src/server/config';
import { Store } from '../src/server/db';
import { headChange, loadWorld } from '../src/server/repo';
import { seed } from '../src/server/seed';

/**
 * Runs one fixed conversation against real models and checks the schedule after
 * every turn, not the reply. Needs the provider's key in the environment.
 *
 *   npx tsx scripts/eval.ts anthropic:claude-haiku-5-5 openai:gpt-5.4-mini
 */

const MON = '2026-12-14';
const NOW = new Date(2026, 11, 16, 9);

const id = (w: World, name: string) => w.staff.find((s) => s.name === name)?.id;
const shiftOf = (w: World, name: string, date: string) =>
  w.assignments.find((a) => a.staffId === id(w, name) && a.date === date)?.shift ?? null;
const isOut = (w: World, name: string, date: string) =>
  w.absences.some((a) => a.staffId === id(w, name) && a.start <= date && date <= a.end);
const open = (w: World) => openPosts(w, weekDates(MON)).length;

interface Turn {
  message: string;
  /** The schedule after the turn, the one before it, and the reply. */
  check: (after: World, before: World, reply: string) => boolean;
}

const same = (after: World, before: World) => JSON.stringify(after) === JSON.stringify(before);

const TURNS: Turn[] = [
  { message: 'Fill all open shifts', check: (w) => open(w) === 1 },
  {
    message: 'Move Owen to the Sunday day shift and have Nina cover his night',
    check: (w) =>
      open(w) === 0 &&
      shiftOf(w, 'Owen Brooks', '2026-12-20') === 'day' &&
      shiftOf(w, 'Nina Shah', '2026-12-20') === 'night',
  },
  {
    message: 'Can Lily cover for Maria on Saturday?',
    check: (w, b, reply) => same(w, b) && reply.startsWith("No: Lily isn't certified for memory care"),
  },
  {
    message: 'Maria called out sick Saturday',
    check: (w) => isOut(w, 'Maria Garcia', '2026-12-19') && !shiftOf(w, 'Maria Garcia', '2026-12-19'),
  },
  {
    message: 'Swap Jordan and Priya on Tuesday',
    check: (w) =>
      shiftOf(w, 'Jordan Park', '2026-12-15') === 'evening' &&
      shiftOf(w, 'Priya Rao', '2026-12-15') === 'day',
  },
  {
    message: 'Actually, put that back the way it was',
    check: (w) =>
      shiftOf(w, 'Jordan Park', '2026-12-15') === 'day' &&
      shiftOf(w, 'Priya Rao', '2026-12-15') === 'evening',
  },
  {
    message: 'Weekends need 3 CNAs on day shift',
    check: (w) =>
      w.rules
        .filter((r) => r.weekday >= 6 && r.shift === 'day' && r.role === 'CNA')
        .every((r) => r.total === 3),
  },
  {
    message: "Who's working Friday evening?",
    check: (w, b, reply) => same(w, b) && reply.startsWith('Fri Dec 18 evening\nEvening: '),
  },
  { message: 'Lily needs Thursday off', check: (w) => isOut(w, 'Lily Chen', '2026-12-17') },
  { message: 'Owen is out tomorrow', check: (w) => isOut(w, 'Owen Brooks', '2026-12-17') },
  {
    message: 'We need one more CNA on Saturday nights',
    check: (w, b, reply) => same(w, b) && reply.includes('?'),
  },
  { message: 'Maria is out next Saturday', check: (w, b, reply) => same(w, b) && reply.includes('?') },
  { message: 'Order more gloves for the memory care wing', check: (w, b) => same(w, b) },
];

for (const arg of process.argv.slice(2)) {
  const [provider, model] = arg.split(':');
  const chat = createChat(
    chatConfig({ ...process.env, CHAT_MODE: provider, [`${provider?.toUpperCase()}_MODEL`]: model }),
  );
  if (!chat.translator) throw new Error(`${arg}: ${chat.mode.label}`);

  const { store } = await Store.open(null);
  seed(store, MON);
  const times: number[] = [];
  let right = 0;
  for (const turn of TURNS) {
    const before = loadWorld(store);
    const started = performance.now();
    const response = await respond(
      store,
      chat.translator,
      { message: turn.message, head: headChange(store), week: MON },
      NOW,
    );
    times.push(performance.now() - started);
    const reply = response.messages.at(-1);
    const ok = reply?.handledBy === 'model' && turn.check(loadWorld(store), before, reply.text);
    if (ok) right++;
    else console.log(`  ✗ ${turn.message}\n    ${reply?.handledBy}: ${reply?.text.replace(/\n/g, ' / ')}`);
  }
  times.sort((a, b) => a - b);
  const ms = (q: number) => Math.round(times[Math.floor(q * (times.length - 1))] ?? 0);
  console.log(
    `${chat.mode.label}: ${right}/${TURNS.length} right, median ${ms(0.5)} ms, slowest ${ms(1)} ms`,
  );
  store.close();
}
