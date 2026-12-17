import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import {
  APICallError,
  generateText,
  RetryError,
  tool,
  type LanguageModel,
  type SystemModelMessage,
  type ToolSet,
} from 'ai';
import type { Proposal } from '../../domain/api';
import { addDays, formatDay, formatShift, formatWeek, weekDates } from '../../domain/dates';
import {
  ABSENCE_KINDS,
  EMPLOYMENT_LABEL,
  ROLE_LABEL,
  ROLES,
  SHIFT_INFO,
  SHIFTS,
  SKILL_LABEL,
  SKILLS,
  pastDay,
  settled,
  type World,
} from '../../domain/model';
import { describePost } from '../../domain/text';
import { describeShortage, shortages } from '../../scheduler/capacity';
import { coverageOn } from '../../scheduler/coverage';
import type { ChatConfig } from '../config';
import { isOperation, onNow, OPERATIONS, type Context } from '../operations';
import { COMMUNITY } from '../seed';
import { HINT, type Interpretation } from './local';

/**
 * The model's whole job: one call that turns the manager's message into one
 * operation from the registry, or the `ask` operation for a question back. It
 * sees the team and the week on screen so it can ground names, dates and asks,
 * and it never executes anything or writes a reply: the server answers reads,
 * and a change it picks is only planned and shown for the manager to apply.
 */

export interface Translator {
  /** "Claude · claude-opus-5-5" */
  label: string;
  /** Named when a call fails: "Anthropic returned 429". */
  vendor: string;
  model: LanguageModel;
}

const TIMEOUT_MS = 20_000;

export function createTranslator(config: Extract<ChatConfig, { kind: 'model' }>): Translator {
  const { apiKey, baseURL, model } = config;
  if (config.provider === 'anthropic') {
    return {
      label: `Claude · ${model}`,
      vendor: 'Anthropic',
      model: createAnthropic({ apiKey, baseURL })(model),
    };
  }
  const openai = createOpenAI({ apiKey, baseURL });
  return {
    label: `OpenAI · ${model}`,
    vendor: 'OpenAI',
    // Compatible servers speak Chat Completions; OpenAI's own newer models only take tools on Responses.
    model: baseURL ? openai.chat(model) : openai.responses(model),
  };
}

/** The rules and the team: the same for every message, so Anthropic caches it with the tools. */
function instructions(world: World): string {
  const shifts = SHIFTS.map((s) => `${s} ${SHIFT_INFO[s].hours}`).join(', ');
  const skills = SKILLS.map((s) => `${s} (${SKILL_LABEL[s]})`).join(', ');
  const team = world.staff
    .map((s) => {
      const certs = s.skills.length ? `, ${s.skills.map((k) => SKILL_LABEL[k]).join(', ')}` : '';
      return `- ${s.name}: ${s.roles.map((r) => ROLE_LABEL[r]).join('/')}${certs}; ${EMPLOYMENT_LABEL[s.employment]}, ${s.maxHours}h a week`;
    })
    .join('\n');
  return `You turn a care manager's chat messages into schedule operations for ${COMMUNITY.name}, ${COMMUNITY.tagline}.

Shifts: ${shifts}. "Morning" is day, "overnight" is night.
Roles: ${ROLES.join(', ')}. "Aide" or "caregiver" is CNA; "nurse" alone is ambiguous between RN and LPN.
Skills: ${skills}. Absences: ${ABSENCE_KINDS.join(', ')}. sick when the manager says they're ill or unwell, in any words; "off", "time off" and vacation are pto, whatever the reason; personal for a personal or family matter; with no reason given, like "is out" or "can't work", unavailable.

- Always call exactly one tool. Never reply in text: the manager doesn't see it.
- Pass people by their full name from the team below. If a name could be two people, or nobody on the team, ask.
- Use only the dates, shifts, roles and people the message names. Leave out optional fields it doesn't mention. The manager sees the change you pick and applies it themselves.
- Pass a request as the manager named it, even for a past day, a shift with no opening, or someone away, booked or uncertified. Don't check it against the schedule or refuse it yourself: the server says what can't be done and why.
- Apply, Cancel and Undo are buttons; you never make them happen. To take back a change, use ask with the choice "Undo".
- A question, however it's worded ("Could Lily take Saturday?", "Is Maria out Friday?", "What if Kevin is out?"), goes to a read tool, never a change. A request ("Can you fill Thursday?") is a change. Something that hasn't happened ("Nina hasn't agreed yet") changes nothing: answer it with a read tool.
- A call-out that also asks for cover, in any words ("Lily's sick Thursday, who can cover?", "Lily called out, can you find someone?"), is the callout: its preview proposes the cover.
- When someone answers an ask ("Ben agreed", "Caleb said no"), use agreed or declined, and pass the ask's id as offer when one of the asks listed fits. With two that fit, ask which. "Nina changed her mind" is changed_mind; a no from someone already booked on the post is still declined.
- To find cover for someone already logged out, name their open post by date, shift and role.
- Fill always takes dates: for "fill all open shifts" pass the Monday and Sunday of the week on screen.
- Coverage rules start today and repeat every week after; pass from only when the manager names the day they start. Plurals and "every" ("Sunday nights", "weekends", "weekend days", "from now on") are standing rules: don't ask which week. "Weekend days" is the day shift on Saturday and Sunday. One standing change can give each weekday its own total ("Saturdays 3 and Sundays 4"): one rule per weekday. A need for particular dates ("Saturday Dec 19 needs 4 CNAs", "this Saturday only") passes those dates as only. A bare weekday in a staffing rule ("Saturday night needs 2 RNs") could mean this Saturday or every Saturday: ask, with both as choices. Different days with different one-off needs are separate changes.
- Numbers are totals per shift and exact: for "one more CNA", "at least 3" or "up to 4" ask for the total. "3 CNAs, 1 with memory care" is total 3 with skilled count 1; "3 memory care CNAs" doesn't say how many of the 3 need it, so ask.
- Use ask when the message could honestly mean two things (like "next Saturday" or "Monday or Tuesday"), is missing a day or person, has a date that doesn't exist or a typo in it, leaves part of a range out ("except Friday", "everything but nights"), or asks for more than one change. Give complete messages as choices. Write dates as the app does: "Sat Dec 19".
- A preview waiting for Apply is listed when there is one. A correction to it ("no, Sunday") is the whole corrected change; it replaces the waiting one.
- Earlier messages, when listed, were already handled. Use them and your last reply only to resolve words like "her", "that day" or an answer to your question, and act on the new message alone.

Team (name: roles, certifications; employment, contracted hours):
${team}`;
}

/** Where the schedule stands right now, from the rows the turn will plan against. */
function situation(world: World, ctx: Context, pending: Proposal | null, lastReply: string | null): string {
  const days = weekDates(ctx.week);
  const now = onNow(ctx);
  const names = new Map(world.staff.map((s) => [s.id, s.name]));
  const posted = days.map((date) => {
    const cells = coverageOn(world, date).map((c) => {
      const who = c.assigned.map((a) => names.get(a.staffId) ?? a.staffId);
      const open = settled(ctx, date, c.shift) ? 0 : c.openSkilled + c.openGeneral;
      const rule = `${c.rule.total}${c.rule.skill ? ` (${c.rule.skilled} ${SKILL_LABEL[c.rule.skill]})` : ''}`;
      return `${c.shift} ${ROLE_LABEL[c.role]} needs ${rule}: ${who.join(', ') || 'nobody'}${open ? `; ${open} open` : ''}`;
    });
    return `${formatDay(date)} (${date})${pastDay(ctx, date) ? ', past' : ''}: ${cells.join(' | ')}`;
  });
  // Who is out and when, never why: the kind of leave stays on this side.
  const away = world.absences
    .filter((a) => a.end >= ctx.week && a.start <= addDays(ctx.week, 6))
    .map(
      (a) =>
        `${names.get(a.staffId)} out${a.shift ? ` (${a.shift} only)` : ''} ${a.start}${a.end === a.start ? '' : ` to ${a.end}`}`,
    );
  const short = days.filter((d) => d >= ctx.today).flatMap((d) => shortages(world, d).map(describeShortage));
  const asks = world.offers
    .filter((o) => o.post.date >= ctx.today)
    .map((o) => `offer ${o.id}: ${names.get(o.staffId)} ${o.status} about ${describePost(o.post)}`);
  return [
    `Today is ${formatDay(ctx.today)} (${ctx.today}). The manager is looking at ${formatWeek(ctx.week)}; the week after starts ${addDays(ctx.week, 7)}. A bare weekday means that day in the week on screen, except in a call-out (someone can't come in), where it's the next one from today; if that isn't the one on screen and the one on screen is still ahead, ask which. Days before today are past: a record of what was worked that nothing changes.`,
    `On the floor at this hour: ${formatShift(now.dates[0] ?? ctx.today, now.shift)} (${SHIFT_INFO[now.shift].hours}). "Right now", "currently" or "at the moment" means that shift: who_is_working with dates ["${now.dates[0]}"] and shift "${now.shift}".`,
    `The week on screen, each shift's need and who holds it:\n${posted.join('\n')}`,
    `Away this week: ${away.join('; ') || 'nobody'}`,
    `Asks on record: ${asks.join('; ') || 'none'}`,
    ctx.opened.length
      ? `The newest change left open: ${ctx.opened.map(describePost).join('; ')}. In a cover question or a fill request, "it", "her shift" or "that shift" means ${ctx.opened.length > 1 ? 'one of these: ask which' : 'that post'}.`
      : 'The newest change left nothing open.',
    `Proven shortages (more posts than people who could possibly work them, so asking and moving can't close them; outside_cover drafts a request): ${short.join(' ') || 'none'}`,
    pending
      ? withoutReasons(
          `Waiting for Apply: "${pending.summary}" (${pending.operation} ${JSON.stringify(pending.input, (k, v: unknown) => (k === 'kind' ? undefined : v))})`,
        )
      : 'No preview is waiting.',
    ...(lastReply ? [`Your last reply: ${withoutReasons(lastReply)}`] : []),
  ].join('\n\n');
}

/**
 * Text the app wrote, with every reason for leave taken out: "called out sick",
 * "on PTO" and "a personal day" all read as out. What the manager types goes as typed.
 */
function withoutReasons(text: string): string {
  return text
    .replace(/\b(?:called out sick|is taking a personal day)\b/gi, 'is out')
    .replace(/\b(?:out sick|on PTO|out on PTO|out on a personal day)\b/gi, 'out')
    .replace(/\b(?:sick|PTO|personal day|personal)\b/gi, 'leave');
}

export interface Turn {
  message: string;
  /** The manager's earlier messages, oldest first, each marked when the app drafted it. */
  history: readonly { text: string; drafted: boolean }[];
  ctx: Context;
  world: World;
  pending: Proposal | null;
  lastReply: string | null;
}

/** Every operation as a tool, in a fixed order, so the cached prefix is the same on every call. */
const TOOLS: ToolSet = Object.fromEntries(
  Object.entries(OPERATIONS).map(([name, op]) => [
    name,
    // Not strict: OpenAI's strict tools make every optional field required, so the model fills them all in.
    tool({ description: op.description, inputSchema: op.input, strict: false }),
  ]),
);

/** The model's input for one turn: what's stable first, marked for Anthropic's cache, then the turn's own state. */
export function promptFor(turn: Turn): { system: SystemModelMessage[]; prompt: string } {
  return {
    system: [
      {
        role: 'system',
        content: instructions(turn.world),
        providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
      },
      { role: 'system', content: situation(turn.world, turn.ctx, turn.pending, turn.lastReply) },
    ],
    prompt: turn.history.length
      ? `Earlier messages, already handled:\n${turn.history.map((m) => `- ${m.drafted ? withoutReasons(m.text) : m.text}`).join('\n')}\n\nNew message:\n${turn.message}`
      : turn.message,
  };
}

/** One provider call. Throws on any provider failure. */
export async function translate(translator: Translator, turn: Turn): Promise<Interpretation> {
  const { toolCalls } = await generateText({
    model: translator.model,
    ...promptFor(turn),
    tools: TOOLS,
    providerOptions: { anthropic: { disableParallelToolUse: true }, openai: { parallelToolCalls: false } },
    maxRetries: 1,
    abortSignal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (toolCalls.length > 1) {
    return { kind: 'reply', text: "No change made. That's more than one change. Send them one at a time." };
  }
  const [call] = toolCalls;
  if (call && isOperation(call.toolName)) return { kind: 'call', name: call.toolName, input: call.input };
  // Text without a tool call never reaches the manager: it can claim a change that didn't happen.
  return { kind: 'reply', text: `No change made. ${HINT}` };
}

/** "Read locally: the model didn't answer (Anthropic returned 429).", on a reply the grammar read instead. */
export function describeFailure(vendor: string, error: unknown): string {
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  const why =
    APICallError.isInstance(cause) && cause.statusCode
      ? `${vendor} returned ${cause.statusCode}`
      : cause instanceof Error && cause.name === 'TimeoutError'
        ? `${vendor} took too long`
        : `${vendor} couldn't be reached`;
  return `Read locally: the model didn't answer (${why}).`;
}
