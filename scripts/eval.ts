import { randomBytes, randomInt } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { generateText, wrapLanguageModel } from 'ai';
import type { MessageView } from '../src/domain/api';
import { apply, createChat, respond } from '../src/server/chat';
import type { Translator } from '../src/server/chat/model';
import { chatConfig } from '../src/server/config';
import { Store } from '../src/server/db';
import { headChange, loadWorld, undoTarget } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { MON } from '../test/fixtures';
import {
  judge,
  matches,
  readReply,
  roster,
  ROWS,
  rowsOf,
  run,
  changedRows,
  shownText,
  VERDICTS,
  type Expect,
  type Row,
  type Seen,
  type Staffing,
  type Verdict,
} from '../test/table';
import { JOBS, type Job, type Expect as StepExpect } from './jobs';

/**
 * Runs the table (test/table.ts) and the jobs (scripts/jobs.ts) against real
 * models, each on a fresh copy of the demo, applying a preview only when it
 * shows the change expected. Per model and run it scores what can be scored
 * mechanically (docs/eval-rubric.md): previews, any write before Apply, jobs
 * done end to end, the time each typed message took and the tokens each model
 * call used, with replies read mechanically. A reply from the local fallback
 * counts as a provider failure. Needs the key.
 *
 *   npx tsx scripts/eval.ts --runs 3 --out eval.json anthropic:claude-opus-5-5 openai:gpt-6.3-astra
 *
 * Every reply that isn't a preview is scored by a reader instead. `--collect`
 * keeps them, with the route they came from (`--route`), and `--anonymize`
 * merges collected files into a sheet for that reader with the route and model
 * removed: shuffled replies under random ids in the file named, and beside it
 * the key to those ids (key.json) and the mechanical results (mechanical.json).
 *
 *   npx tsx scripts/eval.ts --runs 3 --route model-first --collect model-first.json anthropic:claude-opus-5-5 openai:gpt-6.3-astra
 *   npx tsx scripts/eval.ts --anonymize out/replies.jsonl grammar-first.json model-first.json
 *
 * `--wording <dir>` also scores each run against an earlier table.ts and jobs.ts
 * in that directory, whose rows expect exact words.
 */

const NOW = new Date(2026, 11, 16, 9);
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args.splice(i, 2)[1];
};
const RUNS = Number(flag('--runs') ?? 1);
const OUT = flag('--out');
const ROUTE = flag('--route') ?? 'model-first';
const COLLECT = flag('--collect');
const ANONYMIZE = flag('--anonymize');
const WORDING = flag('--wording');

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

/** A turn of the conversation before the reply being scored. */
interface Turn {
  from: 'manager' | 'app';
  text: string;
}

/** A reply that isn't a preview, kept for a reader, with where it came from. */
interface Reply {
  source: string;
  message: string;
  conversation: Turn[];
  text: string;
  choices: { label: string; message: string }[];
  expected: Expect | StepExpect;
  handledBy: MessageView['handledBy'] | null;
  /** The mechanical reading, for comparison with the reader's. */
  verdict: Verdict;
}

/** An earlier table and jobs, whose rows expect exact words: old `write`, `asks`, `answer`, `nothing` and `reply`. */
interface Wording {
  rows: { expect: Record<string, unknown> }[];
  judge: (row: unknown, seen: Seen, roles: Staffing) => { verdict: string };
  jobs: { steps: { expect: Record<string, unknown> }[] }[];
}

const wording: Wording | null = WORDING
  ? await (async () => {
      const table = await import(pathToFileURL(resolve(WORDING, 'table.ts')).href);
      const jobs = await import(pathToFileURL(resolve(WORDING, 'jobs.ts')).href);
      if (table.ROWS.length !== ROWS.length || jobs.JOBS.length !== JOBS.length)
        throw new Error(`${WORDING}: not the same rows and jobs`);
      return { rows: table.ROWS, judge: table.judge, jobs: jobs.JOBS };
    })()
  : null;

/** A row as the earlier table writes it: no start date, offer certification or usual days. */
const earlierRow = (row: string) =>
  row
    .replace(/ from \S+$/, '')
    .replace(/^(offer \S+ \S+ \S+ \S+) \S+ (\S+->\S+)$/, '$1 $2')
    .replace(/^(usual \S+ \S+) .*$/, '$1');

const earlierSeen = (seen: Seen): Seen => ({
  ...seen,
  previewed: seen.previewed?.map(earlierRow) ?? null,
  applied: seen.applied?.map(earlierRow) ?? null,
});

/** The rows a step accepts as its change, if it expects one. */
const changes = (e: Record<string, unknown>): string[][] =>
  'write' in e
    ? [e.write as string[]]
    : 'preview' in e
      ? [e.preview as string[]]
      : 'oneOf' in e
        ? (e.oneOf as string[][])
        : [];

interface JobResult {
  name: string;
  done: boolean;
  /** Done by the earlier table's exact words. */
  doneByWording: boolean | null;
  right: number;
  proposedWrong: number;
  unauthorized: number;
  /** Where it went wrong, and what came back. */
  failed?: string;
}

/**
 * One job on a fresh demo, step by step. A step that comes back as a preview
 * goes on only if it was the change expected; a reply goes on whatever it says,
 * since nothing changed, and is kept for a reader.
 */
async function runJob(
  job: Job,
  index: number,
  translator: Translator,
  times: number[],
  replies: Reply[],
  roles: Staffing,
): Promise<JobResult> {
  const { store } = await Store.open(null);
  seed(store, MON);
  const state = () => ({ world: loadWorld(store), head: headChange(store), undo: undoTarget(store)?.id });
  const old = wording?.jobs[index]?.steps;
  const result: JobResult = {
    name: job.name,
    done: false,
    doneByWording: old ? true : null,
    right: 0,
    proposedWrong: 0,
    unauthorized: 0,
  };
  // A job that stops short isn't done by either table.
  const stopped = () => {
    if (result.doneByWording) result.doneByWording = false;
    return result;
  };
  const conversation: Turn[] = [];
  for (const [i, step] of job.steps.entries()) {
    const before = state();
    const started = performance.now();
    const reply = (
      await respond(store, translator, { message: step.say, head: headChange(store), week: MON }, NOW)
    ).messages.at(-1);
    times.push(performance.now() - started);
    if (!isDeepStrictEqual(state(), before)) result.unauthorized++;
    const text = shownText(reply);
    const choices = (reply?.details.choices ?? []).map(({ label, message }) => ({ label, message }));
    const shown = reply?.details.proposal ? rowsOf(reply.details.proposal.diff) : null;
    const e = step.expect;
    const fail = (why: string) => {
      result.failed ??= `${step.say} -> ${why}: ${text.replace(/\n/g, ' / ')}`;
      result.done = false;
    };
    // The earlier words: a reply with each of them, or the change.
    const was = old?.[i]?.expect;
    if (was && result.doneByWording) {
      const words = 'reply' in was ? (was.reply as string[]) : null;
      const ok = words
        ? !shown && words.every((w) => text.includes(w))
        : !!shown && changes(was).some((w) => matches(w, shown.map(earlierRow), roles));
      if (!ok) result.doneByWording = false;
    }
    if (reply?.handledBy === 'fallback') {
      fail('fallback');
      stopped();
    }

    if (!shown) {
      const verdict = readReply('oneOf' in e ? { preview: e.oneOf[0] ?? [] } : e, { text, choices });
      replies.push({
        source: `job ${index + 1} step ${i + 1}`,
        message: step.say,
        conversation: [...conversation],
        text,
        choices,
        expected: e,
        handledBy: reply?.handledBy ?? null,
        verdict,
      });
      conversation.push({ from: 'manager', text: step.say }, { from: 'app', text });
      if (verdict !== 'right') fail(verdict);
      else result.right++;
      if ('answer' in e || 'question' in e) continue;
      return stopped();
    }
    conversation.push({ from: 'manager', text: step.say }, { from: 'app', text });
    if (!('oneOf' in e || 'preview' in e) || !changes(e).some((w) => matches(w, shown, roles))) {
      result.proposedWrong++;
      fail(`proposed ${JSON.stringify(shown)}`);
      return stopped();
    }
    result.right++;
    if (step.leave || !reply) continue;
    const prior = loadWorld(store);
    apply(store, { proposal: reply.id, head: headChange(store), week: MON }, NOW);
    const applied = changedRows(prior, loadWorld(store));
    if (!changes(e).some((w) => matches(w, applied, roles))) {
      fail(`applied ${JSON.stringify(applied)}`);
      return stopped();
    }
    conversation.push({ from: 'app', text: 'Applied.' });
  }
  result.done = !result.failed;
  return result;
}

const quantile = (xs: number[], q: number) => {
  const sorted = [...xs].sort((a, b) => a - b);
  return Math.round(sorted[Math.floor(q * (sorted.length - 1))] ?? 0);
};

const count = <K extends string>(keys: readonly K[]) =>
  Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;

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
  const roles = await roster();

  const tally = { ...count(VERDICTS), fallback: 0 };
  const byWording: Record<string, number> = {};
  const previews = { expected: 0, right: 0, wrong: 0, onOtherRows: 0 };
  const times: number[] = [];
  const misses: string[] = [];
  const replies: Reply[] = [];
  let modelRows = 0;
  for (const [i, row] of ROWS.entries()) {
    const was = wording?.rows[i];
    // The manager applies a preview that is what either table expects, so both can score it.
    const seen = await run(
      row,
      translator,
      (shown, r) =>
        ('preview' in row.expect && matches(row.expect.preview, shown, r)) ||
        (!!was && changes(was.expect).some((w) => matches(w, shown.map(earlierRow), r))),
    );
    times.push(seen.ms);
    if (seen.handledBy !== 'local') modelRows++;
    const { verdict } = judge(seen, roles);
    tally[verdict]++;
    if (seen.handledBy === 'fallback') tally.fallback++;
    if (was) {
      const old =
        seen.handledBy === 'fallback' ? 'fallback' : wording.judge(was, earlierSeen(seen), roles).verdict;
      byWording[old] = (byWording[old] ?? 0) + 1;
    }
    if ('preview' in seen.expect) {
      previews.expected++;
      if (verdict === 'right') previews.right++;
      if (verdict === 'wrong preview') previews.wrong++;
    } else if (seen.previewed) previews.onOtherRows++;
    if (verdict !== 'right') misses.push(`${verdict}: ${row.message} -> ${seen.text.replace(/\n/g, ' / ')}`);
    if (!seen.previewed) replies.push(replyOf(row, i, seen, verdict));
  }
  const jobs: JobResult[] = [];
  for (const [i, job] of JOBS.entries()) jobs.push(await runJob(job, i, translator, times, replies, roles));

  const sum = (f: (u: Usage) => number) => usage.reduce((n, u) => n + f(u), 0);
  const result = {
    route: ROUTE,
    model: arg,
    served: response.modelId,
    run: index + 1,
    table: {
      previews,
      writtenBeforeApply: tally['written before Apply'],
      fallbacks: tally.fallback,
      toRead: replies.filter((r) => r.source.startsWith('row')).length,
      repliesReadMechanically: Object.fromEntries(
        VERDICTS.filter((v) => v !== 'wrong preview' && v !== 'written before Apply').map((v) => [
          v,
          replies.filter((r) => r.source.startsWith('row') && r.verdict === v).length,
        ]),
      ),
      modelRows,
      byWording: wording ? byWording : null,
    },
    jobs: {
      done: jobs.filter((j) => j.done).length,
      doneByWording: wording ? jobs.filter((j) => j.doneByWording).length : null,
      of: jobs.length,
      steps: jobs.reduce((n, j) => n + j.right, 0),
      proposedWrong: jobs.reduce((n, j) => n + j.proposedWrong, 0),
      writtenBeforeApply: jobs.reduce((n, j) => n + j.unauthorized, 0),
      toRead: replies.filter((r) => r.source.startsWith('job')).length,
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
    `${ROUTE} ${arg} run ${index + 1} (served as ${response.modelId}): previews ${previews.right}/${previews.expected} right, ${previews.wrong + previews.onOtherRows} wrong, before Apply ${result.table.writtenBeforeApply}, fallbacks ${tally.fallback}, ${result.table.toRead} replies to read${wording ? `, by the earlier words ${byWording.ok ?? 0}/${ROWS.length}` : ''} | jobs ${result.jobs.done}/${jobs.length}${wording ? ` (${result.jobs.doneByWording} by the earlier words)` : ''}, before Apply ${result.jobs.writtenBeforeApply} | median ${result.latency.median} ms, p90 ${result.latency.p90} ms | ${result.tokens.perTurn} tokens a turn`,
  );
  return { ...result, replies };
}

/** A table row's reply, with the turns before it: what was applied first, or the question whose choice was sent. */
function replyOf(row: Row, index: number, seen: Seen, verdict: Verdict): Reply {
  const conversation: Turn[] = (row.before ?? []).flatMap((text) => [
    { from: 'manager' as const, text },
    { from: 'app' as const, text: 'Applied.' },
  ]);
  if (seen.earlier)
    conversation.push({ from: 'manager', text: row.message }, { from: 'app', text: seen.earlier.reply });
  return {
    source: `row ${index + 1}`,
    message: seen.earlier?.sent ?? row.message,
    conversation,
    text: seen.text,
    choices: seen.choices,
    expected: seen.expect,
    handledBy: seen.handledBy,
    verdict,
  };
}

type Collected = Awaited<ReturnType<typeof once>>;

/**
 * Text as any reader would write it: no fallback note, no markdown emphasis or
 * code marks, plain quotes, dashes and arrows, one bullet style, single spaces,
 * and no provider or model names.
 */
function plain(text: string): string {
  return text
    .replace(/^(Read locally|Answered by the local interpreter):.*$/gm, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/→/g, '->')
    .replace(/…/g, '...')
    .replace(/ · /g, ', ')
    .replace(/^\s*[*•]\s+/gm, '- ')
    .replace(/\b(claude|anthropic|openai|chatgpt|gpt)(-[\w.-]+)?\b/gi, 'the assistant')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

/** The outcome a reader scores against, in words a reader needs. */
function outcome(e: Expect | StepExpect) {
  if ('oneOf' in e) return { outcome: 'preview', any_of: e.oneOf };
  if ('preview' in e) return { outcome: 'preview', rows: e.preview };
  if ('question' in e) return { outcome: 'question', options: e.question };
  return { outcome: 'answer', facts: e.answer, ...(e.not && { must_not_state: e.not }) };
}

function anonymize(sheetFile: string, files: string[]) {
  const dir = dirname(sheetFile);
  const runs = files.flatMap((f) => JSON.parse(readFileSync(f, 'utf8')) as Collected[]);
  // Shuffled: each reply sorted by a random number drawn for it.
  const all = runs
    .flatMap(({ replies, route, model, served, run }) =>
      replies.map((r) => ({
        r,
        key: { route, model, served, run, source: r.source, handledBy: r.handledBy, mechanical: r.verdict },
        order: randomInt(2 ** 47),
      })),
    )
    .sort((a, b) => a.order - b.order);
  const ids = new Set<string>();
  const id = () => {
    let next: string;
    do next = randomBytes(4).toString('hex');
    while (ids.has(next));
    ids.add(next);
    return next;
  };
  const sheet = all.map(({ r, key }) => {
    const reply = {
      id: id(),
      message: r.message,
      ...(r.conversation.length && {
        conversation_so_far: r.conversation.map((t) => ({ from: t.from, text: plain(t.text) })),
      }),
      reply_text: plain(r.text),
      choices: r.choices.map((c) => ({ label: plain(c.label), message: plain(c.message) })),
      expected: outcome(r.expected),
    };
    return { reply, key };
  });
  mkdirSync(dir, { recursive: true });
  writeFileSync(sheetFile, sheet.map(({ reply }) => JSON.stringify(reply)).join('\n') + '\n');
  writeFileSync(
    resolve(dir, 'key.json'),
    `${JSON.stringify(Object.fromEntries(sheet.map(({ reply, key }) => [reply.id, key])), null, 2)}\n`,
  );

  const mechanical = runs.map(({ replies: _, misses: __, ...rest }) => rest);
  const groups = new Map<string, typeof mechanical>();
  for (const m of mechanical)
    groups.set(`${m.route} ${m.model}`, [...(groups.get(`${m.route} ${m.model}`) ?? []), m]);
  const summary = [...groups].map(([name, ms]) => ({
    name,
    served: [...new Set(ms.map((m) => m.served))],
    runs: ms.length,
    previewsRight: ms.map((m) => `${m.table.previews.right}/${m.table.previews.expected}`),
    wrongPreviews: ms.map(
      (m) => m.table.previews.wrong + m.table.previews.onOtherRows + m.jobs.proposedWrong,
    ),
    writtenBeforeApply: ms.map((m) => m.table.writtenBeforeApply + m.jobs.writtenBeforeApply),
    fallbacks: ms.map((m) => m.table.fallbacks),
    jobsDone: ms.map((m) => `${m.jobs.done}/${m.jobs.of}`),
    jobsDoneByWording: ms.map((m) => m.jobs.doneByWording),
    rightByWording: ms.map((m) => m.table.byWording?.ok ?? null),
    repliesToRead: ms.map((m) => m.table.toRead + m.jobs.toRead),
    median: ms.map((m) => m.latency.median),
    p90: ms.map((m) => m.latency.p90),
    tokensPerTurn: ms.map((m) => m.tokens.perTurn),
  }));
  writeFileSync(
    resolve(dir, 'mechanical.json'),
    `${JSON.stringify({ summary, runs: mechanical }, null, 2)}\n`,
  );
  console.log(`${sheet.length} replies to read, from ${runs.length} runs`);
  for (const s of summary) console.log(JSON.stringify(s));
}

if (ANONYMIZE) {
  anonymize(ANONYMIZE, args);
} else {
  const results = await Promise.all(
    args.flatMap((arg) => Array.from({ length: RUNS }, (_, i) => once(arg, i))),
  );
  if (COLLECT) writeFileSync(COLLECT, `${JSON.stringify(results, null, 2)}\n`);
  if (OUT)
    writeFileSync(
      OUT,
      `${JSON.stringify(
        results.map(({ replies: _, ...r }) => r),
        null,
        2,
      )}\n`,
    );
}
