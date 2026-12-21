# Facebook inbox reader (D37, task inb-1)

Module: `src/worker/adapters/facebook_inbox_read.ts`. Tests: `test/fb-inbox.read.test.ts` (headless Playwright on
local fixture pages in `test/fixtures/fb-inbox/`). Evidence level: **SIMULATED** (fixture pages only). Nothing here has
run against live Facebook. Results are testmarket only.

The module is standalone: nothing imports it yet. Task fbw-1 wires it into the Store-UI adapter's `readInbox`.

## What it does

It reads the account's Marketplace inbox in the worker-controlled, signed-in browser context (the account's own
profile), with no extension involved:

1. `page.goto('https://www.facebook.com/marketplace/inbox/')`.
2. It waits until the inbox list holds still: two equal snapshots in a row, within `capMs`.
3. For each row, top first, up to `maxThreads`:
   1. It reloads the inbox (from the second row on) and finds the row again by its exact buyer · title.
   2. It clicks the row's first line (buyer · title) once to open the thread.
   3. It waits for the thread address and the thread view to hold still.
   4. It checks the thread's identity and reads its messages.
4. It returns the result.

The page is read by a plain-JavaScript snapshot evaluated in the page and polled from Node. This is the same pattern
as `facebook_page_read.ts`, ported from the bridge build's inbox reader (`DREIDAS/dreidas-market-lister`
`cycle3/inbox-reader` c5cc72c, `src/content/facebook/inbox/reader.ts`). The snapshot returns only paths, codes,
names, titles, message texts and ids. The shape of every answer is checked, and anything unexpected counts as a failed
snapshot, never as data.

**Allowed actions.** It opens the inbox with `page.goto`. It clicks a mouse on the first line (buyer · title) of an
inbox row, once per thread, with no retry. On the inbox list only, it may make the two plain clicks described in
"Layouts fixed with one click" below: the Selling tab and the Close button of a dismissible info dialog. It does
nothing else: no other click, no keyboard input, no typing, no filling, no scrolling of its own. The tests check this in three ways:

- a recorder in the page logs every key, input and click event, with the row and the part of the row it landed on;
- the keyboard and `fill` are spied on;
- a scan of the module's source bans the input APIs.

Opening a thread may mark it as read on Facebook (UNVERIFIED).

**The click lands on the first line or does nothing.** Playwright's click is given the row's first line, but its
hit check (Playwright 1.64.1's injected script, inspected) retargets that line to the nearest `[role=button]`, which is
the row, and accepts a press on anything inside the row. That includes the row's own "More options" menu
(`[aria-haspopup=dialog]`), which would open a menu instead of the thread. So picking the first line also arms a short
guard in the page:

- it listens on the window, in the capture phase, to `pointerdown`, `mousedown`, `pointerup`, `mouseup` and `click`;
- it ignores events that are not `isTrusted`, and it never creates or sends an event itself;
- a trusted press whose target is not inside the first line is stopped (`preventDefault`, `stopImmediatePropagation`)
  before the page's own listeners see it; the menu stays shut and the thread is left out as `thread_not_opened`;
- it removes itself after the first trusted click, or after `clickTimeoutMs` + 1 s, whichever comes first. The next
  `page.goto` loads a new page, which removes it too.

What is tested:

- a menu over the row's centre: the click goes to the first line and opens the thread;
- a menu over the whole row: the press is stopped, no dialog opens, and the thread is `thread_not_opened`;
- with the guard's two stop calls removed, the whole-row test fails because the menu's dialog opens, so the guard is
  what keeps the menu shut.

Limits (UNVERIFIED live):

- where the menu sits on a live row is not known;
- a listener that the page put on the window's capture phase before the guard was armed still sees the press first;
- if no click follows a pick (the read stops, or the click gives up before pressing), the guard stays for up to
  `clickTimeoutMs` + 1 s. In that time it can stop a person's presses on that page, until their first click.

**Limits.**

- `totalMs` bounds the whole read; when it runs out, the read stops with `read_time_exhausted`.
- Every call into the page (each snapshot `page.evaluate`, the row `page.evaluateHandle`, the navigation and the
  click) is checked against the time left in `totalMs` before it starts, then raced against that time:
  - once the time is spent, no further call is started;
  - a page whose renderer is busy or frozen never answers an evaluate, so the read stops with `read_time_exhausted`
    instead of holding the account's executor;
  - a late call is not retried and not waited for. Its outcome is handled from the moment the call starts. A late
    failure is dropped rather than left as an unhandled rejection, which would end the worker process. A late answer
    is dropped too, and a late row handle is released.

  Tested with:
  - stand-in calls that hang;
  - stand-in calls that fail after the time ran out, with no unhandled rejection seen;
  - a call made after the time ran out, which is never started;
  - a row handle that arrives late and is released;
  - a real busy renderer.
- `capMs` bounds each page wait.
- `navTimeoutMs` and `clickTimeoutMs` bound each navigation and each click; each is also capped by the time left.
- `maxThreads` caps the rows opened per read.
- The defaults are in `DEFAULT_INBOX_READ_TIMING`.

The module keeps no state between reads or between accounts.

## Contract

- `readInbox(ctx: AdapterContext): Promise<InboxThread[]>` has the exact `MarketplaceAdapter['readInbox']` signature.
  It returns only the threads. The test checks this at compile time with `expectTypeOf`.
- `readFacebookInbox(page, timing?)` returns `{ threads, listing_titles, skipped }`:
  - `threads` follows `InboxThreadSchema` in `src/shared/protocol.ts`; each thread is parsed with it in the tests.
  - `listing_titles` maps each `external_thread_id` to the title its header shows.
  - `skipped` holds one code per row left out, in inbox order. When rows were left for a later read,
    `over_thread_limit` is added once at the end.
- `newestUnansweredBuyerMessage(thread)` returns the buyer's newest message when the buyer spoke last, or `null` when
  we spoke last or the thread has no messages. It is defined on threads this reader returned, and the reader returns
  only threads whose every message id is stable (see the hash rule). A thread whose ids cannot be proven stable is left
  out as `history_incomplete` or `message_id_mixed`, so no newest-unanswered answer is ever given for it: that is the
  fail-closed case.
- `messageIdFor(threadId, direction, position, text)` is the hash rule below.

Each thread has these fields:

| field | value |
|---|---|
| `external_thread_id` | `fb:<listing item id>:<thread id from the address>`. This is the same `fb:<digits>:<key>` form the extension adapter uses. |
| `external_listing_id` | The item id from the single `/marketplace/item/<id>` link in the thread's own box, outside the message log. |
| `buyer_handle` | The buyer's display name as the row shows it. |
| `messages` | Oldest first, at most the newest 500. Each message has `{ external_message_id, direction: IN or OUT, body, sent_at }`. `sent_at` is Facebook's displayed stamp text, such as "8:31 PM", not an ISO time. |

## Identity rules

**Thread.**

- The thread id is the number in the address after the click, `/messages/t/<5–30 digits>/`.
- The thread is accepted only when all of these hold:
  - the header `[aria-label="Conversation titled <buyer> · <title>"]` and the message log
    `[aria-label="Messages in conversation titled <buyer> · <title>"]` each appear exactly once and match the clicked
    row's buyer · title exactly;
  - the lowest box holding both contains no other header and no other log;
  - when the row carries its own thread link, the link's id equals the address id.
- A title-only match is never accepted.
- A row whose buyer · title appears twice in the list is not opened (`ambiguous_row`).
- A buyer shown as "You", or a blank buyer, cannot be told apart from our own side (`ambiguous_buyer`).

**Listing.**

- The listing must have exactly one distinct item id inside the thread's box.
- Item links inside the message log or inside a bubble are ignored, so a buyer cannot paste one in.
- No item id gives `no_listing`; two item ids give `ambiguous_listing`.

**Message.**

- Bubbles are the outermost `[role="button"][aria-label^="Enter, Message sent "]` in the log. Each label is parsed as
  `Enter, Message sent <when> by <who>[: <text>]`.
- `<who>` is "You" for OUT or the buyer's exact name for IN. Any other author skips the thread (`unknown_author`), and
  an unparseable label skips it too (`message_unreadable`).
- These are dropped as nobody's words:
  - Facebook's opening line, "<buyer> started this chat." (by the buyer, wherever it shows);
  - bubbles with no text (attachments or the listing card).
- **The start of the thread is rendered** when the log's first bubble with text is that opening line. Only the first
  text counts: the same words later in the log do not mark the start.
- The message id is:
  - **`fbm:<id>`** when the bubble sits inside a `[data-message-id]` holder that contains only that bubble, and the id
    matches `[0-9A-Za-z._:$-]{1,150}`. A Facebook id seen twice is reported once. The same id with different content
    skips the thread (`message_conflict`).
  - **Otherwise `fbh:` + SHA-256 hex** of `["fb-inbox-message-v1", threadId, direction, position, text]`. `position` is
    the number of earlier kept messages in the same thread with the same direction and the same text, so the first is
    0. Two equal texts ("Still there?" twice) get two different ids.
- **One id scheme per thread.** Whether a bubble's Facebook id is used depends on how the bubble is wrapped: an id
  on a holder that also holds another bubble is not used, and an id that does not match the pattern counts as none.
  In a thread where some messages have a usable Facebook id and others do not, one message could be `fbm:` on one read
  and `fbh:` on the next, so it would be ingested twice and could be answered twice. Such a thread is left out
  (`message_id_mixed`). A returned thread is all `fbm:` or all `fbh:` (tested: Facebook ids on some messages and not
  on others).
- **When `fbh:` ids are stable.** The position must count from the start of the thread. Counted from whatever part of
  the history is in view, it is not stable, and the cloud's ingest (dedupe on `(account_id, external_message_id)`,
  reply key `send_reply:<account>:<thread>:<message id>`) would go wrong both ways:
  - *history shrinks*: an old "Yes" drops out of view and the buyer sends a new "Yes"; the new one would take the old
    one's id, be dropped as a duplicate, and never be answered;
  - *history grows*: more history renders and an answered "Yes" moves from position 0 to 1; it would get a new id and
    could be answered twice.

  So the rule is: **a thread is returned only when the start of the thread is rendered, or when every kept message has
  a Facebook id (`fbm:`).** Otherwise it is left out as `history_incomplete`: no id and no newest-unanswered answer is
  handed out for it, and it is read again next time. With the start in view and the history only growing at the end,
  a new message never takes a hashed id already used, and an older message's hashed id never changes (tested: history
  shrinks, history grows, a partial window with Facebook ids, a partial window with one message lacking one).
- **Limits of the rule** (UNVERIFIED live):
  - the scheme can flip between reads. Suppose every message has a usable Facebook id on one read, and none does on
    the next (or the other way round). Each read uses one scheme, so neither is left out, yet every message's id
    changes between the two. The cloud would ingest the thread again and could answer its newest message twice. One
    read cannot see this. Holding replies when a thread's id scheme changes needs the thread's scheme to be remembered
    between reads (a follow-up for the cloud or fbw-1);
  - a message removed from the middle of the thread (an unsent message) can shift the positions after it;
  - a buyer who sends exactly "<their display name> started this chat." as the first message in view of a partial
    window makes that window look like the start;
  - a long thread that never renders its start and has no Facebook ids is never read. Whether live threads show their
    start or carry message ids is the first thing the supervised live run must observe.
- A message over 10,000 characters skips the thread (`message_too_long`).

## Stop states (the whole read ends)

| Page | Error | Meaning |
|---|---|---|
| A login path, `/marketplace/` with no inbox, or any password field | `SessionLostError('LOGGED_OUT')` | The session is gone. The executor reports ACCOUNT_NOT_READY. M10: pause the account. Never sign in. |
| `/checkpoint`, `/two_step_verification`, `/two_factor` or `/auth_platform` | `SessionLostError('CHALLENGED')` | A challenge is shown. It is never solved or bypassed. |
| Facebook's block or rate-limit words in the main region, or in a dialog or alert dialog outside it | `FacebookAccountRestrictedError` (a `PreconditionError` with message `FACEBOOK_ACCOUNT_RESTRICTED`) | The account is restricted. Nothing more is done on it. |
| Not the inbox | `InboxUnavailableError('wrong_page')` | The page is something other than the inbox. Carries the layout record. |
| No main region, or the Selling tab still not selected after the one tab click | `InboxUnavailableError('layout_unsupported')` | Unsupported layout. Fails closed, with the layout record. |
| A dialog or alert dialog open over the list, with no restriction words in it, that is not dismissible or did not close after two clicks | `InboxUnavailableError('dialog_open')` | Fails closed, with the layout record. What the dialog is, is not known: fbw-1 and M10 decide whether this pauses the account. |
| The list never holds still | `InboxUnavailableError('list_not_rendered')` (with the layout record) or `('page_error')` | Read again later. |
| Navigation failed | `InboxUnavailableError('navigation_failed')` | |
| `totalMs` passed | `InboxUnavailableError('read_time_exhausted')` | |

These stops apply both on the inbox and on a thread after a click. Every error message is a fixed code; none carries
page text, a name or a message. An inbox that stays empty for the whole `capMs` window returns `[]`.

**Restriction scan.** The scan reads Facebook's words in two places:

- the page's main region, or the whole page when there is no main region;
- every dialog or alert dialog (`[role=dialog]`, `[role=alertdialog]`) outside the main region.

So a notice shown over the page stops the read as a restriction, not as `dialog_open` or `thread_not_rendered`. Before
reading each one, the scan takes a detached copy and removes from it every region that holds text a buyer chose:

- the inbox rows (`div[role=button]`);
- the thread header `[aria-label^="Conversation titled "]`, which holds the buyer's display name;
- the message log and its bubbles;
- the composer (`[contenteditable]`);
- any link to a thread (`a[href*="/messages/t/"]`);
- a side conversation list: `[role=navigation]`, `[role=row]`, `[role=gridcell]`, `[role=listitem]`, `[role=option]`.

So a buyer who quotes "You're temporarily blocked", or who is named "Limit Reached", does not stop the read as a
restriction, even inside a dialog. The tests cover:

- a quoted phrase;
- a buyer named "Limit Reached" in the header;
- a side list of threads with restriction-like names and previews;
- buyer text in a dialog (a conversation row and a thread link), which ends the read as `dialog_open`, not as a
  restriction.

A real notice outside those regions still stops the read. This is tested on the same page, in a dialog outside the
main region (on the inbox and on a thread), and in an alert dialog outside the main region (on the inbox). The side
list layout and where Facebook shows a notice are the fixture's guesses and are UNVERIFIED live. A live notice placed
inside one of those regions would not be seen.

## Layouts fixed with one click (fix-inbox-layout-unsupported)

Live, 2026-12-03 (Pilot Dealer account, box worker 1122d98): every read ended `layout_unsupported`. Why is not known: the
reader kept no record of the page. The reader now fixes only the layouts a person would fix with one plain click, and
records the structure of any other.

**Handled (fixtures in `test/fixtures/fb-inbox/pages.ts`, tests in `test/fb-inbox.read.test.ts`):**

| Layout | Click | Limit |
|---|---|---|
| Another tab is selected (Buying, All, ...) and an unselected tab labelled exactly "Selling" is in the main region, outside any dialog | One click on the Selling tab | Once per inbox opening (also after a reload between threads). A tab that does not switch ends `layout_unsupported`. |
| A dismissible info dialog is open over the list | One click on its Close button | Twice per inbox opening. A dialog that stays ends `dialog_open`. |

A dialog is dismissible only when all of these hold:

- its role is `dialog` (never `alertdialog`);
- it holds no input, textarea, select, contenteditable, textbox, form, iframe or nested dialog;
- it holds no thread link, login link or checkpoint link;
- it has exactly one button labelled Close or Dismiss, and at most two other buttons;
- neither its label nor its text holds a deny word: password, passcode, log in, sign in, confirm, verify,
  verification, identity, security, suspicious, checkpoint, code, PIN, restricted, restriction, blocked, disabled,
  appeal, locked, unusual, captcha, two-factor, authentication, limit, policy, warning.

The close click comes before the tab click; the tab is never clicked while any dialog is open. Neither click is made on
a login, checkpoint or challenge page, on a restricted page or off the inbox path: those stops run first and are
unchanged (`SessionLostError`, `FacebookAccountRestrictedError`). Both clicks use the same in-page guard as the row
click, so a press that would land anywhere but the target is stopped before the page sees it. Tested: identity, PIN,
code, field, alert, no-Close, too-many-buttons and verify dialogs are never clicked; restriction, password, checkpoint
and login pages still stop the read with no click.

**Not handled (fail closed, with the record):**

- the Messenger layout (`/messages/...` instead of the Marketplace inbox): `wrong_page`;
- a narrow viewport where the tabs collapse into a menu or the list moves out of the main region:
  `layout_unsupported`;
- no main region at all: `layout_unsupported`;
- a Selling tab that does not switch on one click, or a Selling tab outside the main region: `layout_unsupported`;
- any dialog that is not dismissible as defined above: `dialog_open`.

### The layout record

A read that ends `layout_unsupported`, `dialog_open`, `list_not_rendered` or `wrong_page` carries an
`InboxLayoutRecord` (`src/shared/protocol.ts`, `sanitizeInboxLayout`). It holds structure only:

| Field | Content |
|---|---|
| `v`, `read_reason` | 1, and which of the four stops |
| `path` | the page path; each segment kept only if it is a known word (`marketplace`, `inbox`, `messages`, `t`, `you`, `selling`, ...), digits become `:n`, anything else `*` |
| `landmarks` | count per role, from a fixed list (main, navigation, banner, complementary, contentinfo, region, search, form, dialog, alertdialog, tablist, grid, list, feed) |
| `tabs`, `selected_tab` | up to 12 tabs: label from a fixed list (Selling, Buying, All, Unread, Archived, ...) or `other`, selected, inside the main region; the selected label, `none` or `several` |
| `dialogs` | up to 5: the aria-label with every word outside a fixed short list replaced by `*`, whether it is an alert, whether it has a Close button |
| `rows`, `thread_links` | counts |
| `viewport` | width and height |
| `clicks` | Selling tab clicks and dialog closes made in this inbox opening |

It never holds message text, a buyer name, a listing title or a screenshot. The worker sanitises it in the reader and
again in the executor; the cloud sanitises it again before storing; the dashboard again before showing. A name that is
also a word on a fixed list (a buyer called "Selling") would survive as that word, which tells nothing about the buyer.

### Classification and retries

The executor reports a layout stop as `FAILED_NOT_SENT` with reason `INBOX_LAYOUT_UNSUPPORTED` (not
`NETWORK_BEFORE_SEND`) and result `{ error, code: FACEBOOK_INBOX_<READ_REASON>, inbox_layout }`; the journal keeps the
same result with the attempt. `INBOX_LAYOUT_UNSUPPORTED` is in `FINAL_NOT_SENT_REASONS`: the cloud fails the job after
this one attempt and keeps `{ code, inbox_layout }`. Each scheduled round is a new operation, so the next round reads
again. `read_time_exhausted`, `navigation_failed` and `page_error` stay `NETWORK_BEFORE_SEND` and are retried as before.

The Problems page says "The inbox page looks different than expected" with the code in plain words and the record on
one line; the job page has a section "What the box saw on the inbox page".

**Compatibility.** The reason is a free string and the record an optional field of the free-form job result, so an
old cloud accepts a new worker's report. It does not know the reason as final, so it retries it like any not-sent
reason (up to `maxNotSentRetries`), then fails the job keeping only the code and showing the reason as its code; it
drops the record. A new cloud reads an old worker's
(1122d98 and before) `NETWORK_BEFORE_SEND` with error `Error: FACEBOOK_INBOX_UNAVAILABLE:<layout reason>` as
`INBOX_LAYOUT_UNSUPPORTED` with the matching code and no record, so an old box is not retried four times per round
either.

SIMULATED: every layout above is a fixture. The live page structure stays unknown until a worker with this change is
installed on the box and its first live read sends a record.

## Skip codes (one thread left out; the read goes on)

| code | when |
|---|---|
| `no_listing` | The row has no title, or the thread has no item link. |
| `ambiguous_row` | Two rows have the same buyer · title, or the row's own thread links disagree. |
| `ambiguous_buyer` | The buyer is "You", blank, or over 200 characters. |
| `row_moved` | The row is no longer found exactly when the inbox is read again. |
| `thread_not_opened` | The click did not reach a `/messages/t/<id>/` address. This includes a press the click guard stopped because it would have landed off the row's first line. |
| `thread_not_rendered` | The header or log is missing, a dialog is open, or the view never holds still. |
| `identity_mismatch` | The header names another thread, or the row's link id differs from the address id. |
| `ambiguous_thread` | More than one matching header or log, or no single box holding both. |
| `ambiguous_listing` | Two different item ids. |
| `unknown_author` | A bubble is by someone other than "You" or the buyer. |
| `message_unreadable` | A bubble label cannot be parsed. |
| `message_conflict` | One Facebook message id carries two different messages. |
| `message_too_long` | A message is over 10,000 characters. |
| `history_incomplete` | The start of the thread is not rendered and at least one message has no Facebook id, so its hashed id would not be stable. |
| `message_id_mixed` | The start is rendered, but some messages have a usable Facebook id and others do not, so a message's id could depend on how its bubble is wrapped. |
| `duplicate_thread` | Two rows opened the same thread. |
| `over_thread_limit` | There are more rows than `maxThreads`; the rest wait for the next read. |

## UNVERIFIED against live Facebook

Every selector, path and phrase is UNVERIFIED until a supervised live run. In particular:

- **The thread address `/messages/t/<id>/`.** The one recorded page (`test/fixtures/facebook-fake/thread.html`) is a
  chat dock with no thread address. If clicking a live inbox row opens a dock without changing the address, every
  thread fails closed as `thread_not_opened`, and no wrong data is returned. A different stable thread key would then
  be needed, which is a design change.
- **The inbox address `/marketplace/inbox/`, the Selling tab, and the row structure** (`div[role=button]` rows made of
  `span[dir=auto]` lines, "buyer · title" first). These are taken from the bridge build and not observed live.
- **The row's menu and the first-line click.** Each fixture row has a "More options" menu (`[aria-haspopup=dialog]`)
  inside it, as the bridge build's list does. Where a live row puts that menu is not known, nor whether anything lies
  over a live row's first line. If something covers the first line, the guard stops the press and every thread fails
  closed as `thread_not_opened`.
- **The `data-message-id` attribute, and whether it renders the same way on every read.** It is assumed. Without it,
  every message uses the `fbh:` hash rule; with it on some messages only, the thread is `message_id_mixed`. One read
  cannot catch a whole thread flipping between the schemes from one read to the next (see "Limits of the rule").
- **The opening line as the start of the thread.** In the recorded dock "<buyer> started this chat." is the first
  bubble. Whether a live thread always renders it, or renders only its newest messages, is not known. Threads that do
  not show it fail closed as `history_incomplete`.
- **A side conversation list** next to an open thread (its structure, and so the regions the restriction scan
  removes).
- **The header, log and bubble aria-labels.** They match the recorded dock only. Labels in a language other than
  English are not supported and fail closed.
- **The restriction phrases, and where a notice shows.** The phrases are the same list as `facebook_page_read.ts`,
  minus the listing-review phrase. The fixture shows a notice in the main region, or in a dialog or alert dialog after
  it. Where live Facebook shows one is not known.
- **Whether opening a thread marks it read, and how attachments, photos and the listing card render.** Text-free
  bubbles are dropped.
- **Restriction mapping.** A restriction currently maps to `PreconditionError`, not to an account pause. fbw-1 and M10
  decide how it pauses the account. An open dialog with no restriction words (`dialog_open`) only stops the read;
  fbw-1 and M10 also decide whether it pauses the account.
- **The Selling tab, info dialogs and their Close buttons** (fix-inbox-layout-unsupported). The tab roles, the
  label "Selling", the "Close" aria-label and the dialog shapes are the fixture's guesses. If live Facebook labels them
  differently, the read still fails closed as before, now with a layout record that shows what is there.

## Test harness note

The tests fulfil every request from fixture HTML through `context.route`. Redirects are in-page (`location.replace`),
not HTTP 302: Chromium follows a fulfilled 302 on the real network, bypassing the route. The test browser also
launches with `--host-resolver-rules=MAP * ~NOTFOUND`, so any request no route answers fails to resolve (tested).

# Facebook reply sender (D37, task inb-2)

`src/worker/adapters/facebook_inbox_reply.ts` sends one reply in one Marketplace thread through the same
worker-controlled, signed-in browser session the reader uses, then reads it back. It is not wired yet: fbw-1 plugs
it into the Store-UI adapter's `sendReply` and `findReply`. Evidence so far is SIMULATED only (a routed fake of
Facebook in headless Chromium, `test/fb-inbox.reply.test.ts`). Nothing in it has run against live Facebook.

## Contract

- `sendFacebookReply(page, threadId, text, { expect?, timing? })` returns `{ outcome: 'sent', external_message_id }`
  or `{ outcome: 'unknown', observed }`.
  - `threadId` is the reader's `fb:<listing id>:<thread address id>`.
  - `expect` is `{ buyer, title }`. When it is given, the header must name exactly that buyer and that listing.
    fbw-1 should pass the lead's values.
  - Before the Enter, it throws `SessionLostError` (`LOGGED_OUT`, `CHALLENGED`), `FacebookAccountRestrictedError`,
    or `ActionDefiniteFailureError('REPLY_<CODE>')`. In each case nothing was sent.
- `findFacebookReply(page, threadId, afterMessageId, text, opts?)` returns one of:
  - `{ state: 'present', external_message_id }`: our message with exactly this text appears after the anchor (from
    the start when the anchor is null);
  - `{ state: 'absent' }`: the thread was read in full and the message is not there;
  - `{ state: 'unknown', observed }`: the thread could not be read. An unread thread is never reported as absent.
  It throws the same session and restriction errors. It only reads: `page.goto` and snapshots.
- `facebookReplyFunctions(timing)` and the default exports `sendReply` and `findReply` have the `MarketplaceAdapter`
  shapes.
  - `sendReply` throws `ActionOutcomeUnknownError('REPLY_<observed>')` on an unknown outcome.
  - `findReply` returns `null` only for `absent`. For `unknown` it throws
    `PreconditionError('FACEBOOK_REPLY_UNREADABLE:<code>')`, so the executor never treats an unread thread as "not
    sent".
- This keeps the executor's contract. The executor writes MAYBE_SENT before `act`. On an act error it runs
  `findReply`: present means VERIFIED, anything else stays UNKNOWN. `ActionDefiniteFailureError` is thrown only
  before the Enter.

## Steps

1. Check the text: one line, 1 to 10000 characters, no line breaks, tabs, control or format characters, no double
   spaces, nothing at either end. Otherwise `REPLY_TEXT_INVALID`. Multi-line replies are not supported yet.
   A bad thread id gives `REPLY_THREAD_ID_INVALID`. Both checks run before any navigation.
2. `page.goto` the thread's own address `/messages/t/<id>/`. Then wait until two snapshots agree.
   - The address names this thread.
   - One header and one message log name the same buyer · title, inside one box.
   - The box holds exactly one listing link, and it is the thread id's listing.
   - The messages build with the reader's rules, ids included. The same skip codes refuse: `history_incomplete`,
     `message_id_mixed`, and so on.
   - There is exactly one composer (`[contenteditable][role=textbox]` labelled `Write to <buyer> · <title>`). It is
     in that box and it is empty.
3. Refuse `REPLY_ALREADY_PRESENT` when a message of ours with exactly this text already follows the buyer's newest
   message. A repeated call then never sends the same reply twice. The executor's `findReply` precheck stays the
   first guard.
4. Focus the composer with `focus()`, with no click. Then check again with one snapshot:
   - same address and same header label, else `REPLY_THREAD_CHANGED`;
   - the composer is still this thread's, else `REPLY_COMPOSER_MISMATCH`;
   - it has the focus, else `REPLY_COMPOSER_NOT_FOCUSED`;
   - it is still empty, else `REPLY_COMPOSER_NOT_EMPTY`.
   A title-only match, or an insert into another thread's draft, is refused here.
5. One `keyboard.insertText(text)`: ordinary Playwright input, with no key-by-key typing, no pauses and no
   humanization. Then the same check again, this time requiring the composer to hold exactly the text.
6. One `keyboard.press('Enter')`. It is never repeated.
7. Read back on its own clock (`readBackMs`). The reply counts as sent only when all of these hold in two snapshots
   that agree:
   - the same thread shows one more message of ours with exactly this text than just before the Enter;
   - that message is our newest one;
   - the composer no longer holds the text.
   Anything else ends UNKNOWN with the state seen:
   - `page_closed` (the page or the browser closed);
   - `press_failed`;
   - `logged_out`, `challenged`, `restricted`;
   - `thread_changed`;
   - `reply_not_seen`, `reply_seen_twice`, `newest_out_differs`, `composer_still_holds_text`, `not_settled`;
   - a reader skip code.

Before the Enter, text already entered stays in the composer as a draft. We never clear it with a key press. The next
try then refuses on `REPLY_COMPOSER_NOT_EMPTY` until a person clears it. This fails closed on purpose.

## UNKNOWN rules

- An UNKNOWN is settled only by a later read (`findFacebookReply`, VERIFY_OPERATION). The tests cover:
  - a page closed after the send;
  - a browser restart between the send and the read-back;
  - a send the page never shows;
  - a send that never reached Facebook (UNKNOWN, then `absent`).
- No code path turns an UNKNOWN into sent without a read-back. The test "a send the page never shows" checks this:
  the server has the message, the page does not show it, and the outcome stays UNKNOWN until a later read.
- A session stop during the read-back is reported as UNKNOWN (`logged_out`, `challenged`, `restricted`), not thrown:
  the send may have happened. The executor's verify read then throws the session error.

## UNVERIFIED against live Facebook

- The direct thread address `/messages/t/<id>/` and whether it opens the same thread view the inbox does.
- The composer label `Write to <buyer> · <title>`, and whether Enter sends. Both are taken from the one recorded dock.
- Whether `focus()` and `insertText` reach a live (Lexical) composer, and what its `textContent` reads.
- The bubble shown for our own fresh message, and whether a reload re-renders it with the same label, so that its
  `fbh:` id is stable.
- The short gap between the last check and the Enter. A thread switch inside that gap is not detected before the
  send. The read-back then reports `thread_changed` as UNKNOWN.
- Restriction mapping: as with the reader, fbw-1 and M10 decide how it pauses the account.
