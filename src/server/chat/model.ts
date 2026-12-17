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
 * The model's whole job: one call that turns a message into one operation from
 * the registry, or a short question back. The prompt carries no roster or
 * schedule, only the recent chat, and the model never executes anything; the
 * server answers reads and writes the change, so the calendar is the truth.
 */

export interface Translator {
  /** "Claude · claude-opus-5-5" */
  label: string;
  /** Named when a call fails: "Anthropic returned 429". */
  vendor: string;
  model: LanguageModel;
}

export interface Exchange {
  role: 'user' | 'assistant';
  text: string;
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

Today is ${formatDay(ctx.today)} (${ctx.today}). The manager is looking at ${formatWeek(ctx.week)}: ${week}. A bare weekday means that day in the week on screen; the week after starts ${addDays(ctx.week, 7)}. Weeks before ${ctx.from} are closed.

Shifts: ${shifts}. "Morning" is day, "overnight" is night.
Roles: ${ROLES.join(', ')}. "Aide" or "caregiver" is CNA; "nurse" alone is ambiguous between RN and LPN.
Skills: ${skills}. Absences: ${ABSENCE_KINDS.join(', ')}. Call-outs and "out" are sick; "off", "time off" and vacation are pto; personal only when the manager says so.

- Call exactly one tool, or none when you need to ask. Several changes in one message: ask which to make first.
- Pass people's names exactly as the manager wrote them. You can't see the team or the schedule; the server looks them up.
- Leave out optional fields the manager didn't mention.
- Questions about the schedule go to a read tool. Never answer them yourself.
- Coverage numbers are totals per shift. For an increase like "one more CNA", ask for the total.
- If a date, person or request could honestly mean two things (like "next Saturday"), ask one short question instead of guessing.
- Text you write without a tool call is shown to the manager as is: one or two plain sentences, no markdown.`;
}

/** One provider call. Questions are only offered the read-only operations. Throws on any provider failure. */
export async function translate(
  translator: Translator,
  turn: { message: string; history: readonly Exchange[]; ctx: Context; inquiry: boolean },
): Promise<Interpretation> {
  const tools: ToolSet = {};
  for (const [name, op] of Object.entries(OPERATIONS)) {
    if (!turn.inquiry || op.readOnly)
      // Not strict: OpenAI's strict tools make every optional field required, so the model fills them all in.
      tools[name] = tool({ description: op.description, inputSchema: op.input, strict: false });
  }
  const { text, toolCalls } = await generateText({
    model: translator.model,
    system: systemPrompt(turn.ctx),
    messages: [
      ...turn.history.map((m) => ({ role: m.role, content: m.text })),
      { role: 'user', content: turn.message },
    ],
    tools,
    providerOptions: {
      anthropic: { disableParallelToolUse: true },
      openai: { parallelToolCalls: false },
    },
    maxRetries: 1,
    abortSignal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (toolCalls.length > 1) {
    return { kind: 'reply', text: "That's more than one change. Send them one at a time." };
  }
  const [call] = toolCalls;
  if (call && isOperation(call.toolName)) return { kind: 'call', name: call.toolName, input: call.input };
  return { kind: 'reply', text: text.trim() || HINT };
}

/** "Anthropic returned 429", for the note on a reply the local interpreter answered instead. */
export function describeFailure(vendor: string, error: unknown): string {
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  if (APICallError.isInstance(cause) && cause.statusCode) return `${vendor} returned ${cause.statusCode}`;
  if (cause instanceof Error && cause.name === 'TimeoutError') return `${vendor} took too long`;
  return `${vendor} couldn't be reached`;
}
