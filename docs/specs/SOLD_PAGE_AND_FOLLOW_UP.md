# Sold page, sold follow-ups and in-transit vehicles

Status: SPEC, nothing built. Owner decisions D56 (Sold page with reviewed follow-ups) and D57 (in-transit vehicles held
until they arrive), both 2026-12-02, in `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`. Everything here is
**SIMULATED until run live**. O01/O02 stay EXTERNALLY_DEPENDENT; owner consent does not open them.

Build tasks: `inv-in-transit-status` (D57), `sold-1-mark-sold-cloud` (record the sale, retire, draft follow-ups),
`sold-2-rep-sold-page` (the rep's page, its access and the dashboard link and QR code).

## 1. What the owner asked for

In summary: an extremely easy place where a sales rep, after selling a car, enters who bought it, which car from current
listings, and the rep's name; then every other person who inquired gets a message that this one sold but similar models
are available.

Answers to the three choices, in summary: 1. the recommended option; 2. a desktop and mobile link that is easy to find
without searching the phone or remembering it; 3. hold until arrival.

## 2. Flows

### 2.1 Rep marks a car sold (sold-2 page, sold-1 service)

1. The rep opens the short fixed address (proposed `/sold/`) on a phone or desktop. If this device is remembered (§4),
   the page opens straight away. Otherwise it says "Open your personal link once on this device" and nothing else.
2. The page shows one list: the rep's current listings (vehicles with a LIVE or PENDING_CREATE listing on that rep's
   account), each as year, make, model, stock number and one photo. A search box filters it. Nothing else is shown.
3. The rep picks the car, types who it was sold to (one line, required) and presses **Mark sold**. The rep's name is
   not typed: it is the salesperson the device is remembered for.
4. A confirmation screen: "2019 Honda Civic, stock 1234, marked sold. The listing is being taken down. N people who
   asked about it will get a follow-up after a manager checks it on the Replies page."
5. A second Mark sold of the same car does nothing new and says "already marked sold on <date> by <rep>" (one sale per
   vehicle; the business-operation dedupe rule).

### 2.2 What the cloud does on Mark sold (sold-1)

In one transaction:

- Records the sale (§3), sets the vehicle to SOLD (so the planner never lists it again), and writes an audit entry
  `VEHICLE_MARKED_SOLD` with ids only.
- Asks for a retire of every LIVE listing of that vehicle on every account through the **existing**
  `RETIRE_LISTING` path (`src/cloud/services/jobs.ts`) and its gate. No new bypass. A live Facebook retire still needs
  what that path needs today: the pil-3 approval of the exact operation, the posting switch, stops and pauses, and D41
  (a retire whose outcome is unknown is settled only by a read of the seller's listings; while the live retire is not
  proven, the D41 containment procedure applies). A retire that cannot run is shown as waiting, never as done.

After the commit, for each other person who inquired about that vehicle (§2.3), one follow-up draft is made and stored
on the Replies page (D53). The cloud never sends one by itself.

If the website later marks the same car sold, the inventory sync finds it already SOLD and does nothing more (no second
retire request, no second follow-up). If the website still shows the car as available, the rep's sale wins: the sync
does not set it back to IN_STOCK (sold-1 decides the exact rule and tests it).

### 2.3 Who gets a follow-up

Every buyer conversation (lead thread) about any listing of that vehicle, on every account of the dealership, except:

- a conversation the rep marked as the buyer's (optional tick on the confirmation screen: "This is the buyer's chat");
- a conversation paused, marked do-not-contact or already closed by staff;
- an account whose reply mode is OFF (the draft is still made and shown, but it cannot be sent until the mode allows
  it; the page says so).

The reviewer can always Skip a draft, which is how a buyer's conversation that was not ticked is left out.

### 2.4 The follow-up text

- "Sorry, this one was sold" in the dealership's voice (the global assistant configuration, D52/D54), addressed to the
  person as Facebook shows them, never naming the buyer.
- Up to two similar vehicles that are **really in stock**: same dealership, status IN_STOCK (never IN_TRANSIT, never
  SOLD), not the sold car, ranked by a plain rule (same model, then same make and body type, then nearest price). Only
  facts the inventory stores (D52 (e)): year, make, model, price, mileage where known.
- If no vehicle matches, the text says only that it sold and invites the person to say what they are looking for. **It
  never claims similar vehicles when none is in stock.**
- Drafted from a fixed template with the vehicle facts filled in; the model may reword it only if sold-1 shows the
  reworded text still carries only the given vehicle facts. Same price, credit, trade-in and booking rules as every
  reply (D52); no counter-offer (D54).

### 2.5 Sending (Replies page)

- Follow-up drafts appear on the Replies page as their own group, "Sold follow-ups", one card per conversation with
  Send, Edit, Skip, plus **Send all** for the group.
- Send all sends each card through the same `sendReplyDraft` path as a single Send: one pil-3 approval per exact
  payload, the posting switch, stops, pauses and the account's reply mode. It does not send faster than the account's
  existing limits: the policy's `replies_per_hour` and windows. Cards over the limit stay queued and go out as the
  limit allows; the page shows "3 sent, 5 waiting for the hourly limit".
- A newer buyer message in that conversation makes its waiting follow-up STALE, as with every draft today.

### 2.6 In-transit vehicles (D57, inv-in-transit-status)

- The source extractor reads the website's own in-transit marking (a badge or status text such as "In Transit"). It
  maps to a new availability `IN_TRANSIT` and a vehicle status `IN_TRANSIT`, beside IN_STOCK and SOLD.
- The Vehicles and Inventory pages show it ("In transit, waiting to arrive"), with a count on the overview.
- The planner never plans or posts an IN_TRANSIT vehicle; it is never a similar vehicle in a follow-up.
- When the website stops showing it in transit (and shows it available), the next sync sets it IN_STOCK and it is
  planned like any other car.
- A vehicle already listed that the website later marks in transit is not retired automatically: it is shown on the
  dashboard for a person to decide (engineering proposal; the task may change it with a reason).
- How each website marks in transit is not verified for any dealership yet; the task records what it found per source
  and must not guess from missing photos or price.

## 3. Data kept

| Item | Where | Who sees it |
|---|---|---|
| Sale: vehicle id, the rep's account id (one account per salesperson), sold-at time, buyer's name as typed, the optional buyer conversation id | New table (sold-1 migration), tenant and dealership ids on every row | Staff of that dealership (and platform admins) on the dashboard |
| Retire operations | Existing operations and listings tables | As today |
| Follow-up drafts | Existing `reply_drafts`, with a kind that marks them as sold follow-ups and the sale id | Staff on the Replies page |
| Rep's personal link and remembered devices | New table: hashes only, rep id, created, last used, revoked | Staff see that a link and N devices exist, never the secret |

## 4. Personal data

- **The buyer's name** is personal data. It is stored for the dealership only and shown only on that dealership's
  dashboard. It is never written to a log, an audit entry, an alert, an error message, a job payload sent to the box,
  or a message to any other buyer. Audit entries carry ids only.
- Buyer conversation text and draft text follow D53: never in logs or audit data.
- The rep's name is the display name already kept for the rep's account.
- Retention and deletion of sales records follow O06 (still OPEN); until it is decided, nothing is copied out of the
  cloud database.

## 5. Access model and revocation (sold-2)

- **Personal link:** staff create one per rep on the dashboard (Accounts or Staff page): a short address with a
  256-bit secret (`/sold/#<secret>`, the secret in the fragment so it is not sent in requests or kept in server logs).
  The cloud keeps only its hash.
- **Remembered device:** opening the personal link once sets a long-lived, HttpOnly, Secure, SameSite=Strict cookie
  with a separate device secret (hash stored) tied to that rep. After that the rep opens the fixed short address, or
  the home-screen icon, and is in. No password to remember.
- **Home screen:** the page has a web app manifest and icons so "Add to Home Screen" works on iPhone and Android and on
  desktop browsers that support it. No app store, no push notifications.
- **Dashboard:** each rep's row shows the link (copy button) and a QR code to scan with the phone, and the number of
  remembered devices with their last use.
- **What a remembered device can do:** see that rep's current listings, mark one sold, see its own recent sales. Nothing
  else: no other rep's listings, no inbox, no Replies page, no settings. Every request is checked against the rep's
  tenant and dealership.
- **Revocation:** staff can turn off a rep's link (all devices stop working at once), forget one device, or make a new
  link (the old one stops). A rep whose account is turned off loses access. Every change is audited (ids only).
- **Limits:** a try limit on the page (as for remote sign-in), an Origin check on the Mark sold post, and a cap on sales
  per rep per hour so a lost phone cannot empty the inventory; a mistaken Mark sold is undone by staff on the
  dashboard (the retire already requested is not undone automatically).

## 6. Exposure

- The page is a new **public** path on the cloud's public listener next to `/admin/` and `/remote-sign-in/`
  (`src/cloud/public-listener.ts`). Reps use their own phones on any network, so it cannot be tailnet-only.
- Adding it is a deploy-time **owner approval**: the public dashboard change in `ops/net/public-dashboard.sh` and
  `ops/net/check-exposure.sh` (the allowed handler list and its probes, `test/ops.net-exposure.test.ts`) must be
  changed in the same task and pass before it is installed. Until then the code may ship turned off behind a setting.
- The page shows nothing without a valid remembered device or personal link; unknown, revoked and expired secrets all
  get the same single refusal.

## 7. What is not claimed

- Nothing here is built or run. All tests of these tasks are SIMULATED (fake Facebook, testmarket) until the owner
  approves a live run.
- A live Facebook retire is not proven (D41); the Sold page does not change that. Marking a car sold does not mean the
  listing is down until a read of the seller's listings shows it.
- No follow-up message goes to a buyer without a person pressing Send or Send all on the Replies page.
- How a website marks in transit is not verified for any dealership.
- O01/O02 stay EXTERNALLY_DEPENDENT. Owner consent does not prove Meta's authorization.
