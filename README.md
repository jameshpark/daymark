# Daymark

A weekly staffing desk for a senior care community. Tell it what changed; it shows exactly what it would do, why, and who has to hear about it, and nothing changes until you press **Apply**.

![The hard Saturday after Ben calls out: Maria on PTO and Ben out sick in the Away row, one memory care CNA post open on Saturday day, and the reply saying no single move or ask closes it, read by the local interpreter](docs/screenshot.png)

The demo is Willow House, an assisted living and memory care community: 23 staff across RN, LPN, CNA and Med Tech (8 full-time, 10 part-time, 5 PRN), two certifications (memory care, med pass), each with their own availability, preferred shift and time off. Their contracts carry about 1.27x the hours the week's posts need, full-timers end the week at or near 40 hours, and only five people hold memory care. Last week is closed, this week is in progress with three open shifts, and next week is an empty draft.

## Run

```sh
npm install && npm run dev
```

Node 20, 22 or 24. One process on http://127.0.0.1:3030 (`PORT=4000 npm run dev` to move it). The first run seeds `data/daymark.sqlite`. To start the demo over, stop `npm run dev`, run `npm run reset`, then start it again; reset refuses while the server has the database open. The demo's today is the Wednesday of the week it was seeded in, whatever day you run it; `DAYMARK_CLOCK=real` follows the wall clock instead. No API key needed. Add one to chat through Claude or OpenAI (see Config).

## The 60-second tour

1. Click **Fill all open shifts**. The reply is one line, "Fills 2 shifts · 1 RN still open · 3 people to ask", with **Apply** and **Cancel** right under it. The week shows the two people as dashed "Proposed" tiles; the counts don't move. The preview card says why each person won, that Sunday's day RN would stay open and why, and who could be asked. Press **Apply**.

Then the hard Saturday. Memory care is the scarce certification, and on Saturday the only holders not already working are Caleb, who'd go into overtime, and Ben, a PRN who doesn't usually work Saturdays.

2. Type "This Saturday day shift needs 3 CNAs, 2 with memory care" (say there's a family event). The preview reads "Day CNA 2 (1 memory care) → 3 (2 memory care) on Sat Dec 19 only" and adds one open post. **Apply**.
3. Type "Maria is on PTO Saturday". The preview strikes Maria through, records the PTO once, and says nobody can take her memory care post as things stand, with **Ask Ben** and **Ask Caleb**. **Apply**: two memory care posts are open on Saturday.
4. Click **Ask Caleb**. You get a message to send ("Drafts, nothing is sent") and nothing is booked. Click **Caleb said no** and **Apply**: Caleb now ranks last for that post with "said no".
5. Click **Ask Ben**, then **Ben agreed**, and **Apply**: Ben is on Saturday day. Caleb calls back after all: type "Caleb agreed" and **Apply**. Saturday is full, and each change card lists who to tell.
6. Type "Ben called out sick Saturday" and **Apply**. Maria's PTO stays where it was. The reply says honestly that no single move works and nobody could take it by agreeing to a stretch, so one memory care post stays open, and the inspector shows why each CNA can't.
7. Press the arrow to next week: Saturday shows the standing rule again, 2 CNAs with 1 memory care.
8. Type "Rose called out sick Saturday" (the wrong person) and **Apply**, then press **Undo**. The reply names exactly what it reversed and the schedule is back as it was. Reload the page: the schedule, the chat and the undo target are all still there.

Then try "Fill all open shifts" on next week's empty draft: it staffs it in one preview. Days before today refuse changes.

## How it decides

- **Hard rules never bend:** role, certification, time off, one shift a day and 10 hours' rest (across week boundaries too). **Askable ones can stretch** if the person agrees: usual availability and contracted hours. One place lists every rule a person would break for a post (`src/scheduler/constraints.ts`), and fill books only people who break none. The database refuses a double booking, a wrong role or a missing certification whatever the caller does.
- **Who gets a shift:** core staff before PRN, then the lowest share of contracted hours, then whoever prefers that shift, then fewest certifications another post might need. Every pick carries that reason.
- **Fill is greedy, most constrained post first.** A post nobody can take stays open, says why, and lists ways to close it (below). The repair it looks for is one same-day move plus a backfill, applied both or neither, not the best possible fix.
- **Rule changes never unassign anyone.** Lower a total and the extra people show as "over" so you decide who goes. A need the team can't meet is set anyway, and the preview says how many posts stay open. Only a total above everyone who holds the role asks you to confirm it first, with the math.

## Design decisions

- **A schedule is promises to people, so nothing changes until you Apply a preview that shows exactly what changes and who has to hear about it. Undo is the only other write.** Every change you type, every button and every model reading comes back as a typed proposal the server plans: posts added and removed with reasons, rule totals before and after, absences, the gaps it would leave and the ways to close them, who to tell, and every date it touches, including weeks not on screen. The newest waiting preview also shows on the week as dashed tiles. **Apply** writes it only if the schedule is still the one it was planned on and the plan comes out the same; otherwise you see it planned again at today's cost. **Cancel**, or typing "cancel" or "never mind", sets it aside, even after questions in between; with no preview waiting it says so and never undoes. Only one preview waits at a time: a newer one replaces it. Enter never applies. `preview`, `apply` and `cancel` in `src/server/chat/index.ts`.
- **Asking isn't booking.** "Ask Caleb to work Saturday day", "check with Caleb" and "see if Caleb can" draft a message to Caleb; nothing is booked. A post someone still holds isn't open to ask about: the reply offers to log their leave first. "Caleb agreed" books exactly the post he was asked about; with two asks out it asks which, and if that post was filled or changed since, it asks again rather than booking another. "Caleb said no" is a preview like any change: once applied it ranks him last for that post with "said no", and no fill, handoff, cover or named booking puts him on it until he says yes ("Caleb agreed", "Caleb changed his mind"). Naming him offers exactly that button. Asking again doesn't clear the no, and Undo takes it back. "Ava asked for Friday off" is a request, so its preview reads as approving it. "We have 3 CNAs Saturday" describes the week, so it's answered, never turned into a rule.
- **Ask before you move anyone.** A gap lists up to three people who'd only stretch an askable rule (PRN first, then the lowest share of contracted hours, overtime past 40h last), then the one same-day move, each with who has to agree and which booked shifts change. Options for a post someone already holds read "if Nina can't make it" and book only on a yes. A booked shift is a promise, so asking someone (one OK, nothing else changes) always comes before a move (two OKs, and someone's shift changes). "Nina Shah agreed to work Sun Dec 20 day RN" stretches only those rules and undoes like any change. `whoToAsk` in `src/scheduler/rank.ts`, `fixesFor` in `src/scheduler/repair.ts`, `planAgreed` in `src/scheduler/plans.ts`.
- **Every change card says who to tell.** A change isn't done until the people on it know. The card works it out from the diff, one line per person, and leaves out why anyone else is away. **Copy messages** puts a text for each on the clipboard; Daymark contacts nobody. `src/domain/tell.ts`, with no stored state.
- **One answer to "who can take this post".** The inspector's options, the no-backup flag, "Can Noah cover for Leo Thursday?", handoffs and the same-day move all come from `whoCanTake` in `src/scheduler/cover.ts`, and `test/probes.test.ts` holds them to it. When nobody can take a post directly, the reply says "no direct cover" and shows who could be asked and the move.
- **Flag posts with no backup.** A filled post nobody else could take without asking is the next call-off you can't cover. On a roster this lean that's a lot of them: 17 of this week's posts once it's filled, mostly memory care, med techs and nights. The coverage line counts them, the tile gets a quiet mark and the inspector says why. `withoutBackup` in `src/server/views.ts`.

## Where the AI sits

With a key, the model reads every message you type, the server decides what can change, and Apply is the boundary. The grammar is the keyless path and the instant path for the app's own buttons.

No message writes. The grammar, a model and the fallback all produce the same typed operations (`src/server/operations.ts`), and a change comes back as a preview; only your **Apply** on it, or Undo, writes. `test/boundary.test.ts` runs 100 hand-written messages (`test/table.ts`) with no model, a scripted model that misreads on purpose and a failing one, and checks the schedule is unchanged after each until Apply.

- With a key, every typed message goes to the model, even one the grammar could read: "Maria is under the weather Saturday", "Ben says he'll take it", "sorry, I meant Friday night". It picks one typed operation or asks back; the server plans it into the same preview card and refuses what the rules don't allow. A question is only answered, never turned into a change.
- The grammar (`src/server/chat/local.ts`) reads Undo, Cancel and the app's own commands (a button's draft, a choice the app offered, an example) with no model call; a choice the model offered goes back to the model. With no key it reads everything: a command it reads whole is planned, a question it can answer is answered from the schedule, and anything missing or left over gets a question back with complete messages to send.
- Every reply says which reader handled it, under its text: "Read by the local interpreter", "Read by Claude · claude-opus-5-5" and the like, or the fallback and why. The badge under "Schedule assistant" says which model is configured.
- The model sees the team (roles, certifications, contracted hours), the week on screen with who holds each post and what's open, who's away, open asks by id, the preview waiting for Apply, its own last reply and your last 4 messages. The rules and the team are a cached prefix on Claude; OpenAI caches on its own.
- If the provider fails, the grammar reads that message and the reply says so ("Read locally: the model didn't answer (Anthropic returned 429).").
- Not supported, with or without a model: adding people to the team (it says so), more than one change per message, "except", conditions ("If Maria is out Saturday, have Caleb cover" is only answered), languages other than English, and without a model "her" or "him" for a person.

## Scope

- "Can you fill Saturday?" is a request and runs, because "fill Saturday" is a whole command. "Can Lily cover Saturday?" is a question and changes nothing. A "not", "don't" or "what if" anywhere means nothing is written.
- Names work as the calendar shows them ("Maria G."), as a full name, or as a first name only one person has.
- A bare weekday, "this week" and "next week" count from the week on screen. "Next Saturday" could be either, so it asks.
- A staffing need on a bare weekday ("We need 2 RNs on Saturday night") asks "This Saturday or every Saturday?" with a button for each. Dates, "every", plurals ("Sunday nights", "weekends") and "from now on" go straight to a preview. Different days with different needs in one message ("Sat Dec 19 day needs 3 CNAs and Sun Dec 20 night needs 2 RNs") are offered back as one message each.
- Coverage numbers are totals per shift. A rule change starts today and repeats every week after: "Weekends need 3 CNAs on day shift" sets 3 for every Saturday and Sunday from today. Each rule row keeps the date it took effect, so days before it keep what they needed and a past gap never becomes something to fill. The preview says the start date and, week by week, the posts it adds or removes; a removed post is counted apart, never as filled. "One more CNA" asks for the total. "Saturday Dec 19 day needs 4 CNAs" is a one-off for that date, kept apart from the weekly rules: a later weekly change leaves it alone, and the week after keeps the standing rule. "4 CNAs, 2 with memory care" keeps 2 certified posts, and "3 memory care CNAs" asks how many of the 3 need it.
- "Priya can't work Mondays anymore" and "Hannah can work weekends now" change usual days from today, as a preview like any change; fill and asks read the new ones. Shifts already booked on a day someone no longer works stay booked, and the preview names them. "Kevin can't work Friday" is about one date, and "Hannah can work Saturday" asks whether that's every Saturday or just this one. Usual days have no start date of their own, so "from January" isn't something it can hold yet.
- "Nina agreed to work Sunday day" stretches usual availability and contracted hours, nothing else. If Nina were out sick or already on a shift that day, it refuses and says which rule.
- "Fill all open shifts", "the rest of the week" and fills of this week mean today onward. Days before today, in this week or a closed one, are a read-only record of what was worked: nothing on them is open, and edits, asks and undo of anything that touched them get one plain refusal ("Mon Dec 14 is past, so it stays as worked"). "Who's working Monday?" still answers from the record. A closed week shows "63 recorded" rather than a fill rate.
- Absence is by whole day, and a shift belongs to the day it starts: leave on Saturday frees Saturday's shifts, while Friday's night (11pm to 7am Saturday) stays booked, and the call-out says so and asks whether it needs cover too. Weekly hours count the same way. "Maria is out Saturday day" is leave for that one shift, so she stays bookable for the rest of the day.
- A call-off that names a cover who can't take it ("Maria called out sick Saturday, Lily covers") changes nothing and offers to log Maria out on her own, or with someone who can cover. Leave logged by mistake can be taken back ("Maria isn't out Saturday after all"), and whoever covered keeps the shift.
- When a rule change removes a post someone was waiting to fill, the old card reads "Requirement removed", not "filled". A rule that needs more of a role on one day than the roster has says so, and how many will stay open.
- One change per message. Undo is schedule undo: it walks back changes in order, and a change to a week that has since closed stays. Who to tell and Copy messages are drafts; nothing is sent, so there's nothing to unsend.

## Tradeoffs

- Greedy fill plus one move, not a solver: every pick is explainable, but a gap that needs two moves stays a gap.
- sql.js writes the whole file after each change: no native build on any Node version, fine for one desk, wrong for many writers.
- Each turn loads every row. That's fine at 23 people and a few weeks; past a few hundred staff I'd query by week.
- One certified subset per shift and role ("2 of the 4 day CNAs need memory care"), not arbitrary skill mixes.
- Days before today are a read-only record, so a wrong entry for Monday can't be corrected on Wednesday.

## Open questions and the assumptions I made

- **Who is the user, and what do they do in the first minutes of a call-off?** I assumed the scheduler or director of nursing at a desk, where a call-off is the hot path: log it, see who covers, tell the people involved. So a call-off is one sentence and who to tell is on the same card.
- **Is availability a promise or a default, and who can book outside it?** I assumed a default the person can waive for one shift, and only they can. The manager records that they agreed; fill never books outside it on its own.
- **When is a week posted, and which later changes need the person's agreement?** I assumed there's no separate posted state and every change to someone's booked shift needs their OK, which is why each option counts the shifts it changes. A week closes when it ends.
- **What's the overtime policy, and are doubles or stay-overs allowed?** I assumed overtime starts past 40 hours and is allowed only if the person agrees, so they're asked last. One shift a day and 10 hours' rest are hard, so a double or a stay-over is never offered.
- **Fixed numbers, or ratios and census?** I assumed fixed totals per shift and role, with a certified subset, that the manager changes by chat.
- **One community or many?** I assumed one. Nobody floats between buildings.
- **Who adds and removes staff?** The roster is the seed's 23 people; chat changes usual days but can't hire anyone. I'd want to know whether the roster lives in an HR system first, since that would be the source of truth rather than this app.
- **When does a change to usual days start?** Today, always. "Priya can't work Mondays from January" would need a start date on availability, like coverage rules have.
- **How many hours does the roster carry?** I assumed contracts about 1.27x the posts (640 hours against 504), the low end of what I'd expect a community to carry, with memory care the thinnest: 136 certified hours against 112 hours of certified posts, and those people also work plain posts. I'd check it against a real community's numbers.
- **Who corrects the record for a past day?** I assumed nobody here: days before today are read-only, so a shift worked by someone other than who's booked stays wrong in Daymark. I'd want to know whether payroll or timekeeping owns that correction.

## Config

| Chat                 | Set                                                                             | Default model                   |
| -------------------- | ------------------------------------------------------------------------------- | ------------------------------- |
| Claude               | `ANTHROPIC_API_KEY`, optional `ANTHROPIC_MODEL`, `ANTHROPIC_BASE_URL`           | `claude-opus-5-5`               |
| OpenAI or compatible | `OPENAI_API_KEY`, optional `OPENAI_MODEL`, `OPENAI_BASE_URL` (Chat Completions) | `gpt-6.3-astra` (Responses API) |
| Local interpreter    | no key, or `CHAT_MODE=local`                                                    | none                            |

Set them in your shell or a `.env` (see `.env.example`). With both keys, Claude answers unless `CHAT_MODE=openai`. How both defaults did with the model reading first and with the grammar reading first, on the table and seven multi-turn jobs: [docs/model-eval.md](docs/model-eval.md).

## Checks

```sh
npm run check   # typecheck, lint, format and tests
npm run proof   # the tour and the hard Saturday in a headless browser, each step checked against the schedule
```

`npm run proof` needs `npx playwright install chromium-headless-shell` once, and uses whatever chat mode your environment selects.
