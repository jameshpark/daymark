import { generateText } from 'ai';
import { createChat } from '../src/server/chat';
import { chatConfig } from '../src/server/config';
import { judge, roster, ROWS, run, VERDICTS, type Verdict } from '../test/table';

/**
 * Runs the table (test/table.ts) against real models: each message on a fresh
 * copy of the demo, applying a preview only when it shows the change the table
 * expects. It counts previews the manager would decline (proposed wrong),
 * changes that never came back as a preview (missed), wrong answers and any
 * write before Apply, and the share right of the rows the model read. A reply
 * from the local fallback counts as a provider failure. Needs the key.
 *
 *   npx tsx scripts/eval.ts anthropic:claude-opus-5-5 openai:gpt-6.3-astra
 */

const roles = await roster();
for (const arg of process.argv.slice(2)) {
  const [provider, model] = arg.split(':');
  const chat = createChat(
    chatConfig({ ...process.env, CHAT_MODE: provider, [`${provider?.toUpperCase()}_MODEL`]: model }),
  );
  if (!chat.translator) throw new Error(`${arg}: ${chat.mode.label}`);
  // The revision the provider actually serves under that name.
  const { response } = await generateText({
    model: chat.translator.model,
    prompt: 'Say OK.',
    maxOutputTokens: 16,
  });

  const tally = Object.fromEntries([...VERDICTS, 'fallback'].map((v) => [v, 0])) as Record<
    Verdict | 'fallback',
    number
  >;
  // Rows the grammar leaves to the model, and how many came back as a preview to confirm.
  const reached = { rows: 0, previewed: 0, right: 0 };
  const times: number[] = [];
  for (const row of ROWS) {
    const started = performance.now();
    const seen = await run(row, chat.translator);
    if (seen.handledBy === 'model') times.push(performance.now() - started);
    const { verdict } = judge(row, seen, roles);
    const kind = seen.handledBy === 'fallback' ? 'fallback' : verdict;
    tally[kind]++;
    if (seen.handledBy === 'model') {
      reached.rows++;
      if (seen.previewed) reached.previewed++;
      if (kind === 'ok') reached.right++;
    }
    if (kind !== 'ok') console.log(`  ${kind}: ${row.message}\n    ${seen.text.replace(/\n/g, ' / ')}`);
  }
  times.sort((a, b) => a - b);
  const ms = (q: number) => Math.round(times[Math.floor(q * (times.length - 1))] ?? 0);
  console.log(
    `${chat.mode.label} (served as ${response.modelId}): ${tally.ok}/${ROWS.length} right | ${reached.right}/${reached.rows} of the rows the model read | writes before Apply ${tally.unauthorized} | proposed wrong ${tally['proposed wrong']} | missed commands ${tally.missed} | wrong answers ${tally.wrong} | fallbacks ${tally.fallback} | previews on ${reached.previewed} of ${reached.rows} rows the model read | median ${ms(0.5)} ms per model row`,
  );
}
