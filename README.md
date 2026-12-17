# Daymark

A weekly staffing desk for a senior care community. Tell it what changed; it shows what it did and why.

![The week after "Fill all open shifts": two posts filled with reasons, one gap, and who could be asked to close it](docs/screenshot.png)

The demo is Willow House, an assisted living and memory care community: 30 staff across RN, LPN, CNA and Med Tech, two certifications (memory care, med pass), full-time, part-time and PRN, each with their own availability, preferred shift and time off. Last week is closed, this week is in progress with a few gaps, and next week is an empty draft.

## Run

```sh
npm install && npm run dev
```

Node 20, 22 or 24. One process on http://127.0.0.1:3030 (`PORT=4000 npm run dev` to move it). The first run seeds `data/daymark.sqlite`. To start the demo over, stop `npm run dev`, run `npm run reset`, then start it again. No API key needed. Add one to chat through Claude or OpenAI (see Config).

## The 60-second tour

1. Click **Fill all open shifts**. Two posts fill, each with why that person won. Sunday's day RN stays open: nobody can take it without bending a rule. The reply lists three people who could be asked, each with what it would take, then the one same-day move. Each option says who has to agree and which booked shifts change.
2. Click **Nina agreed** on the first option. It drafts "Nina Shah agreed to work Sun Dec 20 day RN" into the box; press Enter. 63 of 63, and the summary adds "1 with no backup": Nina's tile gets a small mark, and selecting it says nobody else could take it without asking.
3. Type "Maria called out sick Saturday". Maria moves to the Away row, the shift shows struck through, and the replacement glows. The card's **Who to tell** reads "Maria G.: off Sat Dec 19, covered" and Caleb's new shift; **Copy messages** copies a text for each.
4. Type "Swap Jordan and Priya on Tuesday".
5. Press **Undo**. The reply names exactly what it reversed. Reload the page: the schedule, the chat and the undo target are all still there.

Then try the arrows: "Fill all open shifts" on next week's empty draft staffs it in one message, and last week refuses changes.

## How it decides

- **Hard rules never bend:** role, certification, time off, one shift a day and 10 hours' rest (across week boundaries too). **Askable ones can stretch** if the person agrees: usual availability and contracted hours. One place lists every rule a person would break for a post (`src/scheduler/constraints.ts`), and fill books only people who break none. The database refuses a double booking, a wrong role or a missing certification whatever the caller does.
- **Who gets a shift:** core staff before PRN, then the lowest share of contracted hours, then whoever prefers that shift, then fewest certifications another post might need. Every pick carries that reason.
- **Fill is greedy, most constrained post first.** A post nobody can take stays open, says why, and lists ways to close it (below). The repair it looks for is one same-day move plus a backfill, applied both or neither, not the best possible fix.
- **Rule changes never unassign anyone.** Lower a total and the extra people show as "over" so you decide who goes. Ask for more people than hold the role and it refuses with the math.

## Design decisions

- **Ask before you move anyone.** A gap lists up to three people who'd only stretch an askable rule (PRN first, then the lowest share of contracted hours, overtime past 40h last), then the one same-day move, each with who has to agree and which booked shifts change. A booked shift is a promise, so on the seed asking Nina (one OK, nothing else changes) leads the move (two OKs, and Owen's shift changes). "Nina Shah agreed to work Sun Dec 20 day RN" stretches only those rules and undoes like any change. `whoToAsk` in `src/scheduler/rank.ts`, `fixesFor` in `src/scheduler/repair.ts`, `planAgreed` in `src/scheduler/plans.ts`.
- **Every change card says who to tell.** A change isn't done until the people on it know. The card works it out from the diff, one line per person, and leaves out why anyone else is away. **Copy messages** puts a text for each on the clipboard; Daymark contacts nobody. `src/domain/tell.ts`, with no stored state.
- **Flag posts with no backup.** A filled post nobody else could take without asking is the next call-off you can't cover. I measured it on the seed before building it: a filled week has none, after Nina agrees there's one (Nina's Sunday day), and next week filled has one. Few enough to mean something, so the coverage line counts them, the tile gets a quiet mark and the inspector says why. `withoutBackup` in `src/server/views.ts`.
- **Only the grammar or your Apply writes.** A model can read wording the grammar doesn't know, but what it reads becomes a preview you apply. More below.

## Where the AI sits

A change is written only from a command the local grammar reads in full, or from your **Apply** on the exact change a preview showed you; what a model says never writes by itself. Both paths are `respond` and `apply` in `src/server/chat/index.ts`, and `test/boundary.test.ts` holds them to 100 hand-written messages (`test/table.ts`) with no model, a scripted model that misreads on purpose and a failing one.

- The grammar (`src/server/chat/local.ts`) reads every message first, with no model call. A command it reads whole runs, a question is answered from the schedule, and anything missing or left over gets a question back with complete messages to send. Undo and anything with "not", "don't" or "what if" never reach a model.
- What a model adds is wording the grammar doesn't know, like "Maria is under the weather Saturday" or "Jordan and Priya want to trade Tuesday". It picks one typed operation (`src/server/operations.ts`) or asks back; the server plans it and shows a preview card. Apply plans the stored operation again and writes only if the schedule and the plan are unchanged; otherwise you get the new preview. Each preview applies once. The badge under "Schedule assistant" says who is answering.
- The model sees a system prompt (today's date, the week on screen, the vocabulary and the rules above) and your last 4 messages, never the server's replies, the roster or the schedule.
- If the provider fails, the grammar answers and the reply says so ("Answered by the local interpreter: Anthropic returned 429").
- Not supported, with or without a model: more than one change per message, "except", conditions ("If Maria is out Saturday, have Caleb cover" is only answered), languages other than English, and without a model "her" or "him" for a person.

## Scope

- "Can you fill Saturday?" is a request and runs, because "fill Saturday" is a whole command. "Can Lily cover Saturday?" is a question and changes nothing. A "not", "don't" or "what if" anywhere means nothing is written.
- Names work as the calendar shows them ("Maria G."), as a full name, or as a first name only one person has.
- A bare weekday, "this week" and "next week" count from the week on screen. "Next Saturday" could be either, so it asks.
- Coverage numbers are totals per shift, and rules repeat every week from this week on: "Weekends need 3 CNAs on day shift" sets 3 for every Saturday and Sunday. "One more CNA" asks for the total, "Saturday Dec 19 needs 4 CNAs" asks whether you mean every Saturday, and a closed week refuses rule changes. "4 CNAs, 2 with memory care" keeps 2 certified posts, and "3 memory care CNAs" asks how many of the 3 need it.
- "Nina agreed to work Sunday day" stretches usual availability and contracted hours, nothing else. If Nina were out sick or already on a shift that day, it refuses and says which rule.
- One change per message. Undo is schedule undo: it walks back changes in order, and a change to a week that has since closed stays. Who to tell and Copy messages are drafts; nothing is sent, so there's nothing to unsend.

## Tradeoffs

- Greedy fill plus one move, not a solver: every pick is explainable, but a gap that needs two moves stays a gap.
- sql.js writes the whole file after each change: no native build on any Node version, fine for one desk, wrong for many writers.
- Each turn loads every row. That's instant at 30 people and a few weeks; past a few hundred staff I'd query by week.
- One certified subset per shift and role ("2 of the 4 day CNAs need memory care"), not arbitrary skill mixes.
- Weeks close, not days: you can still correct Monday on Wednesday.

## Open questions and the assumptions I made

- **Who is the user, and what do they do in the first minutes of a call-off?** I assumed the scheduler or director of nursing at a desk, where a call-off is the hot path: log it, see who covers, tell the people involved. So a call-off is one sentence and who to tell is on the same card.
- **Is availability a promise or a default, and who can book outside it?** I assumed a default the person can waive for one shift, and only they can. The manager records that they agreed; fill never books outside it on its own.
- **When is a week posted, and which later changes need the person's agreement?** I assumed there's no separate posted state and every change to someone's booked shift needs their OK, which is why each option counts the shifts it changes. A week closes when it ends.
- **What's the overtime policy, and are doubles or stay-overs allowed?** I assumed overtime starts past 40 hours and is allowed only if the person agrees, so they're asked last. One shift a day and 10 hours' rest are hard, so a double or a stay-over is never offered.
- **Fixed numbers, or ratios and census?** I assumed fixed totals per shift and role, with a certified subset, that the manager changes by chat.
- **One community or many?** I assumed one. Nobody floats between buildings.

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
