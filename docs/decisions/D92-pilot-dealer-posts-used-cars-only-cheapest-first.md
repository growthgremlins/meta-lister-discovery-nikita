# D92: Pilot Dealer posts used cars only, the cheapest first

- **ID:** D92
- **Date:** 2026-12-09
- **Status:** Current
- **Status in the original record:** owner answer in an interactive session, 2026-12-09 about 23:56Z
- **Source:** Owner, in the session working on issue #374
- **Replaces:** the "2027 models first" order for Pilot Dealer (#382)

## Decision

The owner's direction, in summary: post used cars only, cheapest first; include it in tonight's cloud update after 5; let Salesperson C's 4:26 post go.

What it means:
- A dealership's posting rules have two more fields: which cars to post (any car, or used cars only) and the posting
  order (newest model year first, or lowest price first). Both are on the dashboard's posting rules page (D53). Every
  dealership keeps any car, newest year first, until someone changes it.
- "Used" is a car the source calls used or certified. A new car, or a car whose condition the source does not give, is
  held with its reason shown.
- Only new posts are affected: the rule changes nothing about live listings, and a post already queued goes out. (The box
  cannot change a live price yet, and take-downs are switched off for both Pilot Dealer accounts as of 2026-12-09.)
- D79 still holds: the listed price includes the documentary fee. The Store prices a used car without it, so the box types
  the approved price into the Store's own price box before it fills the form.

## How it is built (engineering, not the owner's words)

- A car whose website record was read for both colors and lacks one is held (`COLOR_MISSING`): Facebook's form needs both.
- A car whose website color name neither the Store nor the box can turn into one of Facebook's colors is held too
  (`COLOR_NOT_KNOWN`, #417), so it takes no posting slot: on 2026-12-10 a car named only "Electric" used one and stopped
  before Publish. Both sides read `src/shared/vehicle-colors.ts`. A name added there goes on the boxes first, then the cloud.
- "Cover background for cars without one" (`default_background`): such a car gets this background on its cover, and its
  second photo is left out when it has four photos or more (D67).
- "Ad pictures that several cars share" (`leave_out_shared_photos`): Keep by default, Leave out for Pilot Dealer (below).

## Follow-up answers (owner, same session, 2026-12-10 about 00:22Z)

In summary: all have clean titles; leave the Value Vault picture out; install tonight.

- Asked whether Pilot Dealer sells used cars without a clean title: no. The Store ticks "This vehicle has a clean title" on
  every post and we keep no title records, so this answer is what the tick rests on. Another dealership needs its own answer
  before it posts used cars.
- The dealership's "Value Vault" ad picture is left out of new listings.
- A car with no picture but that ad (owner, 2026-12-10 about 06:45Z, issue #409): hold any car whose only picture is the ad until real photos are on the website. It waits with its reason on the plans page (`ONLY_SHARED_PHOTOS`) and the next car
  takes its turn. This applies where ad pictures are left out; a listing that is already up is not changed by it.
