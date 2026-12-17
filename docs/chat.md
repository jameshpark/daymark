# What the chat understands

Every message comes back as an answer, a question or a preview. Only **Apply** on a preview, or **Undo**, writes.

## With a key and without one

- **With a key**, the model reads every typed message, including ones the grammar could read: "Maria is under the weather Saturday", "Ben says he'll take it", "sorry, I meant Friday night". It picks one typed operation from `src/server/operations.ts` or asks back. The server plans that operation into the same preview and refuses what the rules don't allow.
- **Without a key**, the grammar (`src/server/chat/local.ts`) reads everything. A command it reads whole is planned, a question it can answer is answered from the schedule, and a message it can't place changes nothing and offers what it could have meant.
- **Either way**, the grammar reads Undo, Cancel and the app's own commands (a button's draft, a choice the app offered) with no model call. A choice the model offered goes back to the model. A bare "yes" or "no" while a preview waits points at its Apply and Cancel, since only those settle it.
- If the provider fails, the grammar reads that message and the reply says so ("Read locally: the model didn't answer (Anthropic returned 429).").
- The model sees the team, the week on screen with who holds each post and what's open, who is out and on which dates, asks on record, proven shortages, the posts the newest change left open, the waiting preview, its own last reply and your last 4 messages. Your typed messages go as typed. In everything the app wrote (the reply, the preview, a button's draft you sent) the reason for leave is taken out: "out sick" and "on PTO" both read as "out".

## Phrasing the grammar reads

| Job                     | Examples                                                                                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Set what a shift needs  | "Weekends need 3 CNAs, 2 med techs and 1 RN on day shift", "Every weekday we need 2 RNs on nights", "This Saturday day shift needs 3 CNAs, 2 with memory care"                 |
| Rule from a later date  | "Weekends need 3 CNAs on day shift starting Monday"                                                                                                                            |
| Fill                    | "Fill all open shifts", "Fill this week", "Auto-fill next week", "Fill Sunday"                                                                                                 |
| Leave and call-outs     | "Maria called out sick Saturday", "Maria is on PTO Saturday", "Maria is out Saturday day", "Maria isn't out Saturday after all"                                                |
| Take off, swap, replace | "Take Caleb off Friday and find cover", "Swap out Caleb on Friday and fill the gap", "Replace Caleb on Friday", "Swap Ava and Jordan on Friday", "Give Leo's Thursday to Noah" |
| Book someone            | "Put Nina on Sunday day", "Move Priya to Wednesday day"                                                                                                                        |
| Ask and record answers  | "Ask Nina to work Sunday day", "check with James about Sunday day", "Nina agreed", "Nina said no", "Nina changed her mind"                                                     |
| Usual days              | "Priya can't work Mondays anymore", "Hannah can work weekends now"                                                                                                             |
| Questions               | "Who can cover Sunday day?", "Is Maria working Friday?", "When is Maria working this week?", "Who is on shift right now?", "Are 3 CNAs required Saturday day?"                 |

The in-app **Examples** and every step of the tour read the same way with or without a key.

## Reading rules

- **Requests and questions.** "Can you fill Saturday?" is a request and runs, because "fill Saturday" is a whole command. "Can Lily cover Saturday?" is a question and changes nothing. A call-out that asks for its cover ("Lily's sick Thursday, who can cover?", "…can you find someone?") is the call-out, whose preview proposes the cover. A "not", "don't" or "what if" anywhere means nothing is written. When the model reads a question or a stop as a change, the grammar's answer to it comes back instead. "We have 3 CNAs Saturday" describes the week, so it's answered, never turned into a rule.
- **Names** work as the calendar shows them ("Maria G."), as a full name, or as a first name only one person has.
- **Dates.** Except in a call-out, a bare weekday, "this week" and "next week" count from the week on screen. "Next Saturday" and "next weekend" could be either, so they ask. A bare weekday in a call-out, or in taking one back, is the next one from today: with next week on screen, "Rose called out sick Saturday" asks "Sat Dec 19 (the next one) or Sat Dec 26 (on screen)?".
- **Standing rules and one-offs.** Coverage numbers are totals per shift. A rule starts today, or on the date you give, and repeats every week after; days before it keep what they needed. "Saturday Dec 19 day needs 4 CNAs" is a one-off for that date. A need on a bare weekday ("We need 2 RNs on Saturday night") asks "This Saturday or every Saturday?". Dates, "every", plurals and "from now on" go straight to a preview. "4 CNAs, 2 with memory care" keeps 2 certified posts, and "3 memory care CNAs" asks how many of the 3 need it.
- **Usual days** change from today. Shifts already booked on a day someone no longer works stay booked, and the preview names them. "Kevin can't work Friday" is about one date, and "Hannah can work Saturday" asks whether that's every Saturday or just this one.
- **Fills** of this week, "the rest of the week" and "all open shifts" mean today onward.
- **The past.** Days before today, and shifts that already ended, are the record of what was worked. Edits, asks and undo that touch them get one plain refusal ("Mon Dec 14 is past, so it stays as worked").
- **Leave** is by whole day unless it names a shift, and a shift belongs to the day it starts: leave on Saturday frees Saturday's shifts, while Friday's night stays booked, and the call-out asks whether it needs cover too.
- **Asks.** "Caleb agreed" books exactly the post he was asked about; with two asks out it asks which, and if that post changed since, it asks again. An ask nobody has answered keeps that person out of auto-fill for that day. A no after the person was booked reads as a call-out and takes them off.
- **Pronouns.** "Who could I get for her shift", "who can cover it" and "fill it" mean the post the newest change left open, and ask which if it left several. After a reply that suggests booking someone ("Yes, Lily Chen could take the open Thu Dec 17 day CNA"), "put her on it" or "book her" previews that booking. Without a model these are the only pronouns read.
- **A cover who can't take it.** "Maria called out sick Saturday, Lily covers" changes nothing when Lily can't, and offers to log Maria out on her own or with someone who can.

## Not supported

With or without a model: adding people to the team, more than one change per message (it offers them back one at a time), "except", conditions ("If Maria is out Saturday, have Caleb cover" is only answered), and languages other than English.
