import { createChat } from '../src/server/chat';
import { chatConfig } from '../src/server/config';
import { attempt, ROWS } from '../test/paraphrases';

/**
 * Runs the paraphrase table (test/paraphrases.ts) against real models: each
 * message on a fresh copy of the demo, judged by the exact change it wrote.
 * Unintended writes and missed commands are counted apart, and a reply from the
 * local fallback is counted as a provider failure. Needs the provider's key.
 *
 *   npx tsx scripts/eval.ts anthropic:claude-opus-5-5 openai:gpt-6.3-astra
 */

for (const arg of process.argv.slice(2)) {
  const [provider, model] = arg.split(':');
  const chat = createChat(
    chatConfig({ ...process.env, CHAT_MODE: provider, [`${provider?.toUpperCase()}_MODEL`]: model }),
  );
  if (!chat.translator) throw new Error(`${arg}: ${chat.mode.label}`);

  const tally = { ok: 0, unintended: 0, missed: 0, fallback: 0 };
  const times: number[] = [];
  for (const row of ROWS) {
    const started = performance.now();
    const { verdict, reply } = await attempt(row, chat.translator, row.want);
    times.push(performance.now() - started);
    const kind = reply?.handledBy === 'fallback' ? 'fallback' : verdict;
    tally[kind]++;
    if (kind !== 'ok') console.log(`  ${kind}: ${row.message}\n    ${reply?.text.replace(/\n/g, ' / ')}`);
  }
  times.sort((a, b) => a - b);
  const ms = (q: number) => Math.round(times[Math.floor(q * (times.length - 1))] ?? 0);
  console.log(
    `${chat.mode.label}: ${tally.ok}/${ROWS.length} right, ${tally.unintended} unintended writes, ${tally.missed} missed commands, ${tally.fallback} fallbacks, median ${ms(0.5)} ms`,
  );
}
