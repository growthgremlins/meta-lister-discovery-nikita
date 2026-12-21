# Replies: check each answer before it goes to a buyer

For a person at the dealership. Owner decision D53 (2026-12-01): on day one every reply to a Marketplace buyer waits on
the dashboard, and nothing reaches the buyer until a signed-in person presses **Send**. Everything is done on the
dashboard; no command line is needed.

## Turn it on for a salesperson

1. Sign in to the dashboard and open **Accounts**.
2. In the salesperson's row, the **Replies** column has a choice:
   - **Off**: no replies are written and nothing is sent to a buyer on its own (owner decision 2026-12-12, #458).
   - **Review each reply**: the assistant writes a suggestion and it waits on the Replies page for you. A new Facebook
     salesperson starts here.
   - **Automatic**: the earlier automatic replies (pil-5a), the only mode that answers a buyer without a person. It also
     needs the account's "Auto reply setting: Yes" and every Facebook gate that already applied. It is not the day-one
     mode.
3. Choose **Review each reply** and press **Save**. Only an admin can change it, and every change is recorded.
   Leaving **Automatic** stops every automatic reply that has not reached the box yet.

Note shown under the choice: **Buyer conversations will show as read in this salesperson's Facebook inbox.** The box
opens the conversations to read them (observed 2026-11-30), so the salesperson's own Facebook shows them as read.

## Answer buyers

Open **Replies** in the menu. The number next to it is how many replies are waiting. The page checks for new ones every
30 seconds; what you have typed stays as it is.

Each card shows:

- the buyer's first name, the vehicle and its price, and which salesperson and dealership it is for;
- the last 6 messages of the conversation (**Show earlier messages** opens the rest);
- the suggested reply in a box you can change.

Then one click:

- **Send**: sends the text in the box as it is now, edited or not. It goes to the dealership's box, which sends it from
  the salesperson's Facebook. A reply must be 1 to 2000 characters and cannot contain `{{` or `}}`.
- **Skip**: nothing is sent to that buyer, and the card goes away.
- **Draft again**: shown when the assistant could not write a suggestion. It asks once per press.

When the assistant could not write a suggestion, the card says **No draft:** and why, and the box is empty: write the
reply yourself and press Send.

If the buyer writes again before you answer, the old suggestion is replaced by a new one for the newest message, so you
never answer an old question by mistake. If you press Send on a card that has just been replaced, the page says so and
your text is not sent.

Pressing Send twice sends one reply: the page says "This reply was already approved. Nothing more was sent."

## Only conversations about our listings

A suggestion is written only for a buyer who wrote about a listing Dreidas posted for this salesperson (#458, #441).
A buyer who wrote about a listing the salesperson posted on his own gets no suggestion and no card, and nothing is sent
to him from this page; answer him on Facebook. Cards of that kind made before this change are taken off the page (kept,
not deleted). This replaces the earlier "Listed by the salesperson" cards (task ai-8).

## After sending

**Send** approves the reply; the box then sends it. **Approved today** (closed until you open it) lists the replies
approved today with who approved them and where each one is: Approved: waiting for the box, Sending, Sent: confirmed by
the box, Not confirmed yet: being checked, Not sent: stopped, or Not sent. A reply says **Sent** only when the box
confirmed it is on Facebook. "Being checked" is never sent a second time on its own; the box first checks whether it
went out.

## Who can do what

- Admins of the dealership group send, edit, skip and change the setting.
- Other staff see the page and the suggestions, but cannot send or skip.
- No one sees another dealership group's buyers.

## When Send is refused

The page says why in plain words, for example: the salesperson's account needs attention, work is paused, the box was
removed, or Facebook posting is switched off for this salesperson. Nothing is sent in that case; fix the cause and press
Send again.

## Sold follow-ups (sold-1)

When a vehicle is sold, the other buyers who asked about it hear back once, after a person looks.

- **Mark it sold**: `POST /v1/admin/vehicles/:vehicleId/mark-sold` with `buyer_name` (as staff type it), and
  optionally `buyer_lead_id` (the buyer's conversation) and `account_id` (the selling salesperson), or the admin CLI
  `mark-sold --vehicle <vehicle_id> --buyer-name-file <path> [--lead <lead_id>] [--account <account_id>]`. The sale is
  recorded once; a repeat returns the first sale. The vehicle turns SOLD, so the planner and auto-assign drop it, and
  an inventory sync does not put it back in stock while the sale stands. The listing's retire is asked for through the
  planner's usual step and gates (a Facebook pilot account's retire waits for its approval as always).
- **The follow-ups**: every other conversation about that vehicle or its listing, on any salesperson of the
  dealership, gets one "Sold" draft: the vehicle has been sold, an apology, and up to two similar vehicles that are in
  stock at that moment (year, make, model, price; chosen the same way every time). When nothing similar is in stock,
  the text names none. No draft for the buyer, for a paused conversation, one with no messages, or one already sent a follow-up for an earlier sale of that vehicle; regular
  suggestions for the other buyers about that vehicle are set aside. The buyer's name is never in a draft.
- **On the Replies page** each sold vehicle has its own group above the regular replies: "Sold: 2021 Toyota Camry
  SE". Each draft has Edit, Skip and Send; an admin has **Send all**, which sends every waiting draft of that sale as
  one job each, within each salesperson's hourly reply limit (the pilot setting `replies_per_hour`, else 5 an hour;
  none outside the active hours). What does not fit waits; press Send all again later. If a buyer wrote again since
  the draft was made, it is written again and left for a look instead of being sent.
- **Nothing sends by itself**: in Review each reply and in Automatic the follow-ups wait for a person. With replies
  Off for a salesperson, his follow-ups show but cannot be sent until Review each reply or Automatic is on.
- **Undo** (`POST /v1/admin/sales/:saleId/undo`, CLI `undo-sold --sale <sale_id>`) works on the same day in the
  dealership's time zone: the vehicle goes back to IN_STOCK, the unsent follow-ups are skipped, and the undo is
  recorded. A retire that already ran is not reversed; the planner lists the vehicle again by its usual rules.
- **Lists**: `GET /v1/admin/sales[?dealership_id=]` (CLI `sales`), Send all from the CLI: `send-follow-ups --sale`.
- **Privacy**: the buyer's name is for staff only (the sales list). It is never in logs, audit entries, jobs or
  messages to other buyers; audit entries carry ids only. Give it to the CLI in a file to keep it out of the shell
  history. Code: `src/cloud/services/vehicle-sales.ts`, `src/cloud/assistant/runtime/sold-follow-up.ts`, migration 0043.

## For the operator

- The inbox is read every 10 minutes for READY accounts in Review each reply or Automatic, within the account's active
  hours, only with the cloud setting `META_LISTER_INBOX_SCHEDULE=enabled` (docs/ops/CLOUD_SETTINGS.md). Without it,
  "Check inbox now" still works.
- The same setting from the admin CLI: `reply-mode --account <account_id> --mode OFF|REVIEW|AUTO`
  (`POST /v1/admin/accounts/:accountId/reply-mode`).
- Buyer messages and reply text are never written to logs or to the audit record; the audit keeps who did what, when.
- Code: `src/cloud/services/reply-drafts.ts`, `src/cloud/dashboard/replies-page.ts`, migration 0036.
- Own listings (ai-8): the inbox report's optional `listing_title` and `listing_price_cents` (protocol version unchanged)
  are kept on the lead (`leads.listed_title`, `leads.listed_price_cents`, migration 0037), only for a lead with no
  listing of ours. Worker 0.1.0-ed7c047 does not send them: with it, these buyers already get a suggestion, with the
  "no vehicle is linked" wording, and Send works (it needs only the conversation). The title, the price and the
  inventory match need a worker built from this change; its reader takes the price from the line
  "$<price> - <title>" beside the conversation header (the recorded page's layout; the live layout is UNVERIFIED).
