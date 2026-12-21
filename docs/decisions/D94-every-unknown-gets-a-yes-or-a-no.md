# D94: Every unknown gets a yes or a no, and Meta Lister finds it out by itself

- **ID:** D94
- **Date:** 2026-12-09
- **Status:** Current
- **Status in the original record:** owner answer in an interactive session, 2026-12-09 (Pacific)
- **Source:** Owner, in the session working on issue #374
- **Amends:** D88. An UNKNOWN still never stops an account and nothing pauses by itself; D88's threshold for starting a
  check (3 in a row, or more than 10% of a day) is replaced: every UNKNOWN is checked.

## Decision

The owner's direction:

In summary: clean up all queues, jobs and unknowns; there should be zero unknowns, since there are definite ways to tell whether something happened.

Then, asked whether to build it (mark the four live posts as posted, close the November one as not posted, and use
"Checking" with limited retries from now on): the owner approved building the unknowns fix and deleting the old backups.

What it means:
- The only question is whether it happened. A difference in a post's text is a note on a confirmed post, not a doubt.
- On the dashboard an unknown result reads "Checking", and Meta Lister keeps looking until it has a yes or a no.
- A no takes several looks, because a wrong no means a duplicate post or a second message to a buyer.
- After a no it tries again by itself, with a limit on the number of tries.
- Staff are asked only when Meta Lister cannot find out.

## How it is built (engineering, not the owner's words)

`src/cloud/services/unknown-settle.ts` holds the rule, `src/cloud/services/unknown-watch.ts` runs it every minute.

| | Yes | No | After a no |
|---|---|---|---|
| Post | The box read the listing's id on the account after Publish; or it read none and a look finds the one listing with the car's year, make, model and price, which is no other post's | Only without such an id: 3 looks in a row without it, the last at least 3 h later | The planner may post the car again, inside the posting hours and the day's number; two tries per vehicle version |
| Reply | The message is in the chat (a look, or any inbox read) | 3 looks in a row without it, the last at least 1 h later | D89: the same text, three tries, within six hours of the first |
| Take-down | A look matches: gone or marked sold | 3 looks in a row that still see it up, the last at least 3 h later | The listing is live again; the planner asks for a sold car's take-down again when the account's policy allows it, three tries |
| Warm-up save or group join | A look matches: saved, joined or requested | 3 looks in a row without it, the last at least 3 h later | Nothing: closed, not tried again |

- Looks only read. They run at once, after 15 minutes and at the 1 h or 3 h mark, then every 6 hours.
- One look is not enough for a no: on 2026-12-08 at 21:35Z a check did not find a live reply, and the same check found it
  at 01:31Z, after the box got the long-chat reader (60ff972).
- Every new try passes the gate of its kind (switch, hours, limits) and looks first. The settling itself queues nothing.
- A look for a post reads the first part of the account's selling page, where new posts are. It found all four live posts
  of 2026-12-08 and 2026-12-09.
- When another listing was seen in the post's place, or its id is another post's, there is no answer and staff get a card.
- A post that three looks did not find still counts toward its day's number, because it may have reached Facebook.
- A removed account cannot be looked at again, so its last looks decide. A job there that was never looked at stays open.
- A card on the overview asks staff when the box may not look, when three looks gave no answer, and for a Facebook price
  change (nothing reads it back, and the box does not make them today). The card closes by itself once there is an answer.

## Not covered

GHL operations and bookings with an unknown result keep their own rules (`GHL_OPS_UNKNOWN`, `GHL_BOOKING_UNKNOWN`).
