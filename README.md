# Daymark

A weekly staffing desk for a senior care community. Tell it what changed; it shows what it did and why.

![The week after "Fill all open shifts": two posts filled with reasons, one honest gap and a one-move fix](docs/screenshot.png)

The demo is Willow House, an assisted living and memory care community: 30 staff across RN, LPN, CNA and Med Tech, two certifications (memory care, med pass), full-time, part-time and PRN, each with their own availability, preferred shift and time off. Last week is closed, this week is in progress with a few gaps, and next week is an empty draft.

## Run

```sh
npm install && npm run dev
```

Node 20, 22 or 24. One process on http://127.0.0.1:3030 (`PORT=4000 npm run dev` to move it). The first run seeds `data/daymark.sqlite`. To start the demo over, stop `npm run dev`, run `npm run reset`, then start it again. No API key needed. Add one to chat through Claude or OpenAI (see Config).

## The 60-second tour

1. Click **Fill all open shifts**. Two posts fill, each with why that person won. Sunday's day RN stays open with a tally of who was ruled out and why, and the reply offers one fix.
2. Click **Use this fix**. It drafts "Move Owen Brooks to Sun … day and have Nina Shah cover the night" into the box; press Enter. 63 of 63.
3. Type "Maria called out sick Saturday". She moves to the Away row, her shift shows struck through, and her replacement glows.
4. Type "Swap Jordan and Priya on Tuesday".
5. Press **Undo**. The reply names exactly what it reversed. Reload the page: the schedule, the chat and the undo target are all still there.

Then try the arrows: "Fill all open shifts" on next week's empty draft staffs it in one message, and last week refuses changes.

## How it decides

- **Hard rules never bend**, and one function checks them all (`src/scheduler/constraints.ts`): role, certification, time off, availability, one shift a day, 10 hours' rest (across week boundaries too) and the weekly hour cap. The database refuses a double booking, a wrong role or a missing certification whatever the caller does.
- **Who gets a shift:** core staff before PRN, then the lowest share of contracted hours, then whoever prefers that shift, then fewest certifications another post might need. Every pick carries that reason.
- **Fill is greedy, most constrained post first.** A post nobody can take stays open and says why. If nobody can take it directly, it looks for one same-day move plus a backfill and offers it as a draft, applied both or neither.
- **Rule changes never unassign anyone.** Lower a total and the extra people show as "over" so you decide who goes. Ask for more people than hold the role and it refuses with the math.

## Where the AI sits

- The model translates; the server decides. Each message is one model call (retried once if the provider is busy or unreachable) that picks one typed operation (`src/server/operations.ts`) or asks a question back through the `ask` operation. Tool inputs are strict: unknown fields, an end without a start or a fill without dates are refused. The server plans the operation, writes it in one transaction and replies with its own summary. Text without a tool call never reaches you; you get "No change made" and how to phrase it.
- With no key, a local interpreter maps messages to the same operations with a small grammar (`src/server/chat/local.ts`). If any scheduling word is left over, it asks instead of guessing, and its questions come with complete drafts to send. The badge under "Schedule assistant" says which one is answering.
- Every message is read once into a scope (`src/server/chat/scope.ts`): its dates (a week intersected with any weekdays), shifts, roles, people and numbers, and whether it's a command at all. Before anything is written, whichever interpreter chose the operation, the edit has to fit inside that scope (`src/server/guard.ts`). If it doesn't, nothing is written and the reply says what it understood and asks.
- The model sees a system prompt (today's date, the week on screen, the vocabulary and the rules above) and your last 4 messages, never the server's replies. No roster or schedule goes in; names go to the server as typed. Questions are only offered read operations, and the server answers them from the schedule.
- If the provider fails, the local interpreter answers and the reply says so ("Answered by the local interpreter: Anthropic returned 429"). A slow answer that lands after another tab changed the schedule is refused as stale.

## Scope

- "Can you fill Saturday?" is a request and runs, because "fill Saturday" is a whole command. "Can Lily cover Saturday?" is a question and changes nothing. A "not", "don't" or "what if" anywhere means nothing is written.
- Names work as the calendar shows them ("Maria G."), as a full name, or as a first name only one person has.
- A bare weekday, "this week" and "next week" count from the week on screen. "Next Saturday" could be either, so it asks.
- Coverage numbers are totals per shift, and rules repeat every week from this week on: "Weekends need 3 CNAs on day shift" sets 3 for every Saturday and Sunday. "One more CNA" asks for the total, "Saturday Dec 19 needs 4 CNAs" asks whether you mean every Saturday, and a closed week refuses rule changes. "4 CNAs, 2 with memory care" keeps 2 certified posts, and "3 memory care CNAs" asks how many of the 3 need it.
- A request with "except" or two changes at once asks you to send one change at a time.
- One change per message. Undo walks back through changes in order.

## Tradeoffs

- Greedy fill plus one move, not a solver: every pick is explainable, but a gap that needs two moves stays a gap.
- sql.js writes the whole file after each change: no native build on any Node version, fine for one desk, wrong for many writers.
- Each turn loads every row. That's instant at 30 people and a few weeks; past a few hundred staff I'd query by week.
- One certified subset per shift and role ("2 of the 4 day CNAs need memory care"), not arbitrary skill mixes.
- Weeks close, not days: you can still correct Monday on Wednesday.

## Config

| Chat                 | Set                                                                             | Default model                   |
| -------------------- | ------------------------------------------------------------------------------- | ------------------------------- |
| Claude               | `ANTHROPIC_API_KEY`, optional `ANTHROPIC_MODEL`, `ANTHROPIC_BASE_URL`           | `claude-opus-5-5`               |
| OpenAI or compatible | `OPENAI_API_KEY`, optional `OPENAI_MODEL`, `OPENAI_BASE_URL` (Chat Completions) | `gpt-6.3-astra` (Responses API) |
| Local interpreter    | no key, or `CHAT_MODE=local`                                                    | none                            |

Set them in your shell or a `.env` (see `.env.example`). With both keys, Claude answers unless `CHAT_MODE=openai`. The defaults were measured, not assumed: [docs/model-eval.md](docs/model-eval.md).

## Checks

```sh
npm run check   # typecheck, lint, format and tests
npm run proof   # the tour and every chat action in a headless browser, checked against the schedule
```

`npm run proof` needs `npx playwright install chromium-headless-shell` once, and uses whatever chat mode your environment selects.
