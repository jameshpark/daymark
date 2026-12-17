import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { APICallError, generateText, RetryError, tool, type LanguageModel, type ToolSet } from 'ai';
import { addDays, formatDay, formatWeek, weekDates } from '../../domain/dates';
import { ABSENCE_KINDS, ROLES, SHIFT_INFO, SHIFTS, SKILL_LABEL, SKILLS } from '../../domain/model';
import type { ChatConfig } from '../config';
import { isOperation, OPERATIONS, type Context } from '../operations';
import { COMMUNITY } from '../seed';
import { HINT, type Interpretation } from './local';

/**
 * The model's whole job: one call that turns a message the local grammar
 * couldn't read into one operation from the registry, or the `ask` operation for
 * a question back. The prompt carries no roster or schedule, only the manager's
 * last few messages, and the model never executes anything or writes a reply:
 * the server answers reads, and a change it picks is only planned and shown for
 * the manager to apply.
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

function systemPrompt(ctx: Context): string {
  const week = weekDates(ctx.week)
    .map((d) => `${formatDay(d).slice(0, 3)} = ${d}`)
    .join(', ');
  const shifts = SHIFTS.map((s) => `${s} ${SHIFT_INFO[s].hours}`).join(', ');
  const skills = SKILLS.map((s) => `${s} (${SKILL_LABEL[s]})`).join(', ');
  return `You turn a care manager's chat messages into schedule operations for ${COMMUNITY.name}, ${COMMUNITY.tagline}.

Today is ${formatDay(ctx.today)} (${ctx.today}). The manager is looking at ${formatWeek(ctx.week)}: ${week}. A bare weekday means that day in the week on screen; the week after starts ${addDays(ctx.week, 7)}. Days before ${ctx.today} are past: a record of what was worked that nothing changes.

Shifts: ${shifts}. "Morning" is day, "overnight" is night.
Roles: ${ROLES.join(', ')}. "Aide" or "caregiver" is CNA; "nurse" alone is ambiguous between RN and LPN.
Skills: ${skills}. Absences: ${ABSENCE_KINDS.join(', ')}. sick when the manager says they're ill or unwell, in any words; "off", "time off" and vacation are pto, whatever the reason; personal for a personal or family matter; with no reason given, like "is out" or "can't work", unavailable.

- Always call exactly one tool. Never reply in text: the manager doesn't see it.
- Pass people's names exactly as the manager wrote them. You can't see the team or the schedule; the server looks them up.
- Use only the dates, shifts, roles and people the message names. Leave out optional fields it doesn't mention. The manager sees the change you pick and applies it themselves.
- To take back a change, use ask with the choice "Undo".
- When someone answered an ask ("Ben agreed", "Caleb said no"), use agreed or declined with only what the message names; the server knows what they were asked.
- Fill always takes dates: for "fill all open shifts" pass the Monday and Sunday of the week on screen.
- Questions about the schedule go to a read tool. Never answer them yourself.
- Coverage rules start today and repeat every week after; pass from only when the manager names the day they start. "Lily can't work Mondays anymore" and "Lily can work weekends now" change her usual days with set_availability; "Kevin can't work Friday" is about one date. A need for particular dates ("Saturday Dec 19 needs 4 CNAs", "this Saturday only") passes those dates as only. A bare weekday in a staffing rule ("Saturday night needs 2 RNs") could mean this Saturday or every Saturday: ask, with both as choices. Different days with different needs are separate changes. Numbers are totals per shift; for "one more CNA" ask for the total. "3 CNAs, 1 with memory care" is total 3 with skilled count 1.
- Use ask when the message could honestly mean two things (like "next Saturday"), is missing a day or person, leaves part of a range out, or asks for more than one change. Give complete messages as choices.
- Earlier messages, when listed, were already handled. Use them only to resolve words like "her" or "that day", and act on the new message alone.`;
}

/** One provider call. Questions are only offered the read-only operations. Throws on any provider failure. */
export async function translate(
  translator: Translator,
  turn: { message: string; history: readonly string[]; ctx: Context; inquiry: boolean },
): Promise<Interpretation> {
  const tools: ToolSet = {};
  for (const [name, op] of Object.entries(OPERATIONS)) {
    if (!turn.inquiry || op.readOnly)
      // Not strict: OpenAI's strict tools make every optional field required, so the model fills them all in.
      tools[name] = tool({ description: op.description, inputSchema: op.input, strict: false });
  }
  const { toolCalls } = await generateText({
    model: translator.model,
    system: systemPrompt(turn.ctx),
    prompt: turn.history.length
      ? `Earlier messages, already handled:\n${turn.history.map((text) => `- ${text}`).join('\n')}\n\nNew message:\n${turn.message}`
      : turn.message,
    tools,
    providerOptions: {
      anthropic: { disableParallelToolUse: true },
      openai: { parallelToolCalls: false },
    },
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

/** "Anthropic returned 429", for the note on a reply the local interpreter answered instead. */
export function describeFailure(vendor: string, error: unknown): string {
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  if (APICallError.isInstance(cause) && cause.statusCode) return `${vendor} returned ${cause.statusCode}`;
  if (cause instanceof Error && cause.name === 'TimeoutError') return `${vendor} took too long`;
  return `${vendor} couldn't be reached`;
}
