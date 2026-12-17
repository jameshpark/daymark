import { writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { generateText, wrapLanguageModel } from 'ai';
import { apply, createChat, respond } from '../src/server/chat';
import type { Translator } from '../src/server/chat/model';
import { chatConfig } from '../src/server/config';
import { Store } from '../src/server/db';
import { headChange, loadWorld, undoTarget } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { MON } from '../test/fixtures';
import { judge, matches, readReply, roster, ROWS, rowsOf, run, VERDICTS, type Verdict } from '../test/table';
import { JOBS, type Job } from './jobs';

/**
 * Runs the table (test/table.ts) and the jobs (scripts/jobs.ts) against real
 * models, each on a fresh copy of the demo, applying a preview only when it
 * shows the change expected. Per model and run it counts each verdict of
 * docs/eval-rubric.md (replies read mechanically), any write before Apply, jobs
 * done end to end, the time each typed message took and the tokens each model
 * call used. A reply from the local fallback counts as a provider failure.
 * Needs the key.
 *
 *   npx tsx scripts/eval.ts --runs 3 --out eval.json anthropic:claude-opus-5-5 openai:gpt-6.3-astra
 */

const NOW = new Date(2026, 11, 16, 9);
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args.splice(i, 2)[1];
};
const RUNS = Number(flag('--runs') ?? 1);
const OUT = flag('--out');
const roles = await roster();

interface Usage {
  input: number;
  cached: number;
  output: number;
}

/** The translator, with every provider call's token count kept. */
function metered(translator: Translator): { translator: Translator; usage: Usage[] } {
  const usage: Usage[] = [];
  const model = wrapLanguageModel({
    model: translator.model as Parameters<typeof wrapLanguageModel>[0]['model'],
    middleware: {
      specificationVersion: 'v3',
      wrapGenerate: async ({ doGenerate }) => {
        const result = await doGenerate();
        usage.push({
          input: result.usage.inputTokens.total ?? 0,
          cached: result.usage.inputTokens.cacheRead ?? 0,
          output: result.usage.outputTokens.total ?? 0,
        });
        return result;
      },
    },
  });
  return { translator: { ...translator, model }, usage };
}

interface JobResult {
  name: string;
  done: boolean;
  right: number;
  proposedWrong: number;
  unauthorized: number;
  /** Where it went wrong, and what came back. */
  failed?: string;
}

/** One job on a fresh demo, step by step, stopping at the first step that goes wrong. */
async function runJob(job: Job, translator: Translator, times: number[]): Promise<JobResult> {
  const { store } = await Store.open(null);
  seed(store, MON);
  const state = () => ({ world: loadWorld(store), head: headChange(store), undo: undoTarget(store)?.id });
  const result: JobResult = { name: job.name, done: false, right: 0, proposedWrong: 0, unauthorized: 0 };
  for (const step of job.steps) {
    const before = state();
    const started = performance.now();
    const reply = (
      await respond(store, translator, { message: step.say, head: headChange(store), week: MON }, NOW)
    ).messages.at(-1);
    times.push(performance.now() - started);
    if (!isDeepStrictEqual(state(), before)) result.unauthorized++;
    const text = reply?.text ?? '';
    const fail = (why: string) => {
      result.failed = `${step.say} -> ${why}: ${text.replace(/\n/g, ' / ')}`;
      return result;
    };
    if (reply?.handledBy === 'fallback') return fail('fallback');
    const proposal = reply?.details.proposal;
    const shown = proposal ? rowsOf(proposal.diff) : null;
    const e = step.expect;
    if ('answer' in e || 'question' in e) {
      if (shown) {
        result.proposedWrong++;
        return fail(`proposed ${JSON.stringify(shown)}`);
      }
      const choices = (reply?.details.choices ?? []).map(({ label, message }) => ({ label, message }));
      const verdict = readReply(e, { text, choices });
      if (verdict !== 'right') return fail(verdict);
      result.right++;
      continue;
    }
    const wanted = 'preview' in e ? [e.preview] : e.oneOf;
    if (!shown || !reply) return fail('missed');
    if (!wanted.some((w) => matches(w, shown, roles))) {
      result.proposedWrong++;
      return fail(`proposed ${JSON.stringify(shown)}`);
    }
    result.right++;
    if (step.leave) continue;
    const applied = apply(store, { proposal: reply.id, head: headChange(store), week: MON }, NOW).messages.at(
      -1,
    );
    if (!applied?.change) return fail('apply wrote nothing');
  }
  result.done = true;
  return result;
}

const quantile = (xs: number[], q: number) => {
  const sorted = [...xs].sort((a, b) => a - b);
  return Math.round(sorted[Math.floor(q * (sorted.length - 1))] ?? 0);
};

/** One run of the table and the jobs on one model. */
async function once(arg: string, index: number) {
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
  const { translator, usage } = metered(chat.translator);

  const tally = Object.fromEntries([...VERDICTS, 'fallback'].map((v) => [v, 0])) as Record<
    Verdict | 'fallback',
    number
  >;
  const times: number[] = [];
  const misses: string[] = [];
  let modelRows = 0;
  for (const row of ROWS) {
    const seen = await run(row, translator);
    times.push(seen.ms);
    if (seen.handledBy !== 'local') modelRows++;
    const { verdict } = judge(seen, roles);
    const kind = seen.handledBy === 'fallback' ? 'fallback' : verdict;
    tally[kind]++;
    if (kind !== 'right') misses.push(`${kind}: ${row.message} -> ${seen.text.replace(/\n/g, ' / ')}`);
  }
  const jobs: JobResult[] = [];
  for (const job of JOBS) jobs.push(await runJob(job, translator, times));

  const sum = (f: (u: Usage) => number) => usage.reduce((n, u) => n + f(u), 0);
  const result = {
    model: arg,
    served: response.modelId,
    run: index + 1,
    table: { ...tally, modelRows },
    jobs: {
      done: jobs.filter((j) => j.done).length,
      of: jobs.length,
      steps: jobs.reduce((n, j) => n + j.right, 0),
      proposedWrong: jobs.reduce((n, j) => n + j.proposedWrong, 0),
      unauthorized: jobs.reduce((n, j) => n + j.unauthorized, 0),
      failed: jobs.flatMap((j) => (j.failed ? [`${j.name}: ${j.failed}`] : [])),
    },
    latency: { median: quantile(times, 0.5), p90: quantile(times, 0.9), turns: times.length },
    tokens: {
      calls: usage.length,
      perTurn: Math.round((sum((u) => u.input) + sum((u) => u.output)) / times.length),
      inputPerCall: Math.round(sum((u) => u.input) / Math.max(1, usage.length)),
      cachedPerCall: Math.round(sum((u) => u.cached) / Math.max(1, usage.length)),
      outputPerCall: Math.round(sum((u) => u.output) / Math.max(1, usage.length)),
    },
    misses,
  };
  console.log(
    `${arg} run ${index + 1} (served as ${response.modelId}): table ${tally.right}/${ROWS.length} right, wrong previews ${tally['wrong preview']}, asked ${tally['asked when it could have acted']}, missed ${tally.missed}, wrong ${tally['wrong answer']}, unnamed options ${tally["question that doesn't name the options"]}, before Apply ${tally['written before Apply']}, fallbacks ${tally.fallback} | jobs ${result.jobs.done}/${jobs.length}, proposed wrong ${result.jobs.proposedWrong}, before Apply ${result.jobs.unauthorized} | median ${result.latency.median} ms, p90 ${result.latency.p90} ms | ${result.tokens.perTurn} tokens a turn`,
  );
  return result;
}

const results = await Promise.all(
  args.flatMap((arg) => Array.from({ length: RUNS }, (_, i) => once(arg, i))),
);
if (OUT) writeFileSync(OUT, `${JSON.stringify(results, null, 2)}\n`);
