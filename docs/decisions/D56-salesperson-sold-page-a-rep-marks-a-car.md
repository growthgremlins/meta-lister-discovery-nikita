# D56: Salesperson Sold page

- **ID:** D56
- **Date:** 2026-12-02
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D56; added in commit 5e22df2 (2026-12-02).

## Decision

**Salesperson Sold page: a rep marks a car sold on one very simple page, the listing comes down through the existing retire path, and every other person who inquired gets a reviewed "sorry, it sold" follow-up.** Owner direction, 2026-12-02, in summary: (a) asked how in-transit cars are picked up, and for an extremely easy place where a rep, after a sale, enters who bought which car from current listings and the rep's name, after which every other person who inquired gets a follow-up that this one sold but similar models are available (b) asked three choices (1. follow-up messages wait on the Replies page with a Send all button, the recommended option in line with the reply review decision, instead of going out by themselves; 2. how the rep gets in; 3. in-transit cars held until they arrive versus posted marked in transit), the owner answered, in summary: 1. the recommended option; 2. a desktop and mobile link that is easy to find; 3. hold until arrival. Meaning: (1) one very simple page that works on desktop and phone: the rep picks the car from their current listings and types who it was sold to; the rep's own name comes from who they are signed in as. (2) The system records the sale, takes the listing down through the existing retire path and its gate (no new bypass; a live Facebook retire still needs what that path needs today, D41 and the pil-3 approval), and drafts a message to every other person who inquired about that car: sorry, it sold, with one or two similar vehicles that are really in stock; no claim of similar vehicles when none is in stock. (3) The drafts wait in review on the Replies page (D53, reply review); a Send all button sends them, paced by the account's existing reply limits; nothing goes out by itself. (4) Easy to find again: one short fixed address, the device is remembered after the rep's personal link was opened once, it can be put on the phone's home screen, and the dashboard shows each rep's link and a QR code. (5) The buyer's name is kept for the dealership only: never in logs, audit data or messages to other buyers. A new public path next to /admin/ and /remote-sign-in/ is a deploy-time owner approval and a check-exposure change. SIMULATED until run live; owner consent does not open O01/O02.

## Notes and precedence

2026-12-02, owner present in the interactive session meta-lister-platform box2-live-run, summarized above. Spec: `docs/specs/SOLD_PAGE_AND_FOLLOW_UP.md`. Build tasks: sold-1-mark-sold-cloud, sold-2-rep-sold-page
