# Daymark

A weekly staffing desk for a senior care community. You tell it in plain words what changed: a call-out, a new need, someone who agreed to an extra shift. It shows exactly what it would do, why, and who has to hear about it. Nothing changes until you press **Apply**.

![The 60-second tour: Fill all open shifts previews two picks and the one RN shift nobody can take; Saturday needs a third CNA; Maria's PTO and Ben's call-out leave memory care posts open with the people to ask; Caleb says no, Ben agrees, Caleb agrees; an outside-cover request is drafted; Undo takes the call-out back; next week fills in one preview](docs/tour.gif)

The main ideas:

- **A schedule is promises to people.** Every message comes back as an answer, a question or a preview of exact rows, with the gaps it leaves and who to tell. Only **Apply** (or **Undo**) writes, and Apply re-plans first, so it never writes a stale plan.
- **Hard rules never bend; soft ones are asked.** Role, certification, leave, one shift a day and 10 hours' rest are hard. Usual days and contracted hours stretch only if the person agrees. Auto-fill books people who break neither, so a gap stays open with a reason and the people you could ask.
- **Asking isn't booking.** An ask drafts a message. The manager records the yes or no, and only a yes books. A gap lists who to ask before any move that changes someone's booked shift.
- **Prove a shortage before calling outside.** When a day has more posts than people who could possibly work them, the reply shows that arithmetic and drafts an outside-cover request, alongside any asks that still close part of it.

The demo is Willow House, an assisted living and memory care community: 23 staff across RN, LPN, CNA and Med Tech (8 full-time, 10 part-time, 5 PRN), two certifications (memory care, med pass), each with their own availability, preferred shift and time off. Only four people hold memory care. Last week is closed, this week is in progress with three open shifts, and next week is an empty draft.

## Run

```sh
npm install && npm run dev
```

Node 20.19 or later. One process on http://127.0.0.1:3030 (`PORT=4000 npm run dev` to move it). The first run seeds `data/daymark.sqlite`; to start over, stop the server and run `npm run reset`. The demo's today is the Wednesday of the week it was seeded in, at 9am; `DAYMARK_CLOCK=real` follows the wall clock.

No API key is needed. Without one, a built-in reader covers the tour below and the example buttons in an empty chat. With a Claude or OpenAI key (see Config), the model reads everything you type. What each understands: [docs/chat.md](docs/chat.md).

## The 60-second tour

A button that drafts a message puts it in the box; press **Enter** to send it.

1. Click **Fill all open shifts**. The reply reads "Fills 2 shifts · 1 RN still open · 3 people to ask", with **Apply** and **Cancel** under it. The week shows the two people as dashed blue tiles, and the card says that Sunday's day RN would stay open and how many RNs were ruled out. Press **Apply**.

Then the hard Saturday. Memory care is the scarce certification, and on Saturday the only holders not already working are Caleb, who'd go into overtime, and Ben, a PRN who doesn't usually work Saturdays.

2. Type "This Saturday day shift needs 3 CNAs, 2 with memory care", **Enter**. The preview reads "Day CNA 2 (1 memory care) → 3 (2 memory care) on Sat Dec 19 only" and adds one open post. **Apply**.
3. Type "Maria is on PTO Saturday", **Enter**. The preview strikes Maria through and offers **Ask Ben** and **Ask Caleb**. **Apply**: two memory care posts are open on Saturday.
4. Click **Ask Caleb**, **Enter**. You get a message to send and nothing is booked. Click **Said no** on the card, then **Apply**: Caleb now ranks last for that post.
5. Click **Ask Ben**, **Enter**, then **Said yes** on the card and **Apply**: Ben is on Saturday day. Caleb calls back: type "Caleb agreed", **Enter**, **Apply**. Saturday is full, and each change card's **Details** lists who to tell.
6. Type "Ben called out sick Saturday", **Enter**. Maria's PTO stays. The preview shows the arithmetic, "4 hold memory care; Ben and Maria are out; Caleb and Priya can cover at most 2 of the 3 certified posts", and offers **Draft an outside-cover request**. **Apply**.
7. Click **Draft an outside-cover request**, **Enter**: a dated request with the shift, role, certification and hours, and a **Copy** button. Nothing is sent or booked.
8. Press **Undo**. The reply names what it reversed, Ben is back on Saturday, and the request reads "Out of date". Reload: the schedule, the chat and the undo target are still there.
9. Press the arrow to next week: Saturday shows the standing rule again, 2 CNAs with 1 memory care. "Fill all open shifts" there staffs the empty draft in one preview.

## How it decides

- **One list of rules.** `src/scheduler/constraints.ts` lists every rule a person would break for a post, hard ones first, so an explanation never offers a stretch when a hard rule stands in the way. The database also refuses a double booking, a wrong role or a missing certification.
- **Who gets a shift:** full-timers below contract, then part-timers, then PRN. Within each, the lowest share of contracted hours, then whoever prefers that shift, then fewest certifications another post might need. Every pick carries its reason. Full-time hours come first because they're usually promised with benefits; overtime is only ever asked, and asked last.
- **Fill is greedy, most constrained post first.** The repair it looks for is one same-day move plus a backfill, applied both or neither. Someone with an unanswered ask that day is left out of auto-fill.
- **One answer to "who can take this post".** The inspector, "who can cover", handoffs, the same-day move and the no-backup mark all come from `whoCanTake` in `src/scheduler/cover.ts`.
- **Rule changes never unassign anyone.** Lower a total and the extra people show as "over", so you decide who goes. A rule takes effect on its own start date, and fill and Undo follow it.
- **Who to tell comes from the diff:** anyone whose booked shift changes, plus everyone newly booked. **Copy messages** puts a text for each on the clipboard. Daymark contacts nobody, and nobody's reason for being away is shared.
- **The past is the record.** Days before today and shifts that have ended can't be changed or undone, and a short past shift counts as "went unfilled" rather than open.

## Where the AI sits

The model turns a message into one typed operation (`src/server/operations.ts`) or a question. The server plans it, refuses what the rules don't allow, and shows the preview; only Apply writes. `test/boundary.test.ts` runs 100 messages with no model, a scripted model that misreads on purpose and a failing one, and checks nothing is written before Apply.

With a key, each message goes to the model with the team, the week on screen, asks on record, the waiting preview, its last reply and your last 4 messages. Your messages go as you typed them. Everything the app wrote itself (its replies, the preview and the drafts you send from a button) goes with the reason for any leave taken out, so the model hears who is out and when, never why, unless you type it. Eligibility is decided locally. If the provider fails, the built-in reader takes that message and the reply says so. How Claude and OpenAI did on 100 messages and seven multi-turn jobs: [docs/model-eval.md](docs/model-eval.md).

## Tradeoffs

- Greedy fill plus one move, not a solver: every pick is explainable, but a gap that needs two moves stays a gap. The shortage check counts people, so it never mistakes that gap for one that needs outside help.
- sql.js writes the whole file after each change, and each turn loads every row: no native build, fine for one desk and 23 people, wrong for many writers or hundreds of staff.
- One certified subset per shift and role ("2 of the 4 day CNAs need memory care"), not arbitrary skill mixes.
- Days before today are read-only, so a shift worked by someone other than who's booked stays wrong in Daymark.

## Open questions and the assumptions I made

- **Is availability a promise or a default?** I assumed a default the person can waive for one shift, and only they can. Fill never books outside it on its own.
- **What's the overtime policy, and are doubles allowed?** I assumed overtime starts past 40 hours and needs the person's yes. One shift a day and 10 hours' rest are hard, so a double is never offered.
- **Which streaks and weekend loads are too much?** The seed has Kevin on eight nights in a row, Fri Dec 11 through Fri Dec 18, across two weeks that each meet every rule. I'd ask which runs of nights or weekends matter before adding a rule for them.
- **Should demand follow census or acuity?** I assumed fixed totals per shift and role, with a certified subset. If it should move with census, rules would take a ratio and the day's count.
- **Should staff answer asks in the app?** I assumed the manager asks by phone or text and records the answer, so every yes and no is the manager's entry.
- **Who owns the roster and the record of past days?** Chat changes usual days but can't hire anyone, and past days are read-only. If an HR or timekeeping system owns either, that would be the source of truth.

## Config

| Chat                 | Set                                                                             | Default model                   |
| -------------------- | ------------------------------------------------------------------------------- | ------------------------------- |
| Claude               | `ANTHROPIC_API_KEY`, optional `ANTHROPIC_MODEL`, `ANTHROPIC_BASE_URL`           | `claude-opus-5-5`               |
| OpenAI or compatible | `OPENAI_API_KEY`, optional `OPENAI_MODEL`, `OPENAI_BASE_URL` (Chat Completions) | `gpt-6.3-astra` (Responses API) |
| Built-in reader      | no key, or `CHAT_MODE=local`                                                    | none                            |

Set them in your shell or a `.env` (see `.env.example`). With both keys, Claude answers unless `CHAT_MODE=openai`. `AGENCY_RATE=58` (dollars an hour) adds a cost estimate to outside-cover requests.

## Checks

```sh
npm run check   # typecheck, lint, format and tests
npm run proof   # the tour and the hard Saturday in a headless browser, each step checked against the schedule
```

`npm run proof` needs `npx playwright install chromium-headless-shell` once. With no key, or with `CHAT_MODE=local`, it runs against a scripted stand-in model; with a key, against the real one.
