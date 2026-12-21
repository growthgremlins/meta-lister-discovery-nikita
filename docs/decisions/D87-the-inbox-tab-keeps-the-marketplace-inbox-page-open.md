# D87: Each salesperson's browser gets its own inbox tab, which keeps the Marketplace inbox page open

- **ID:** D87
- **Date:** 2026-12-05
- **Status:** Current
- **Status in the original record:** owner answer in an interactive session, 2026-12-05
- **Source:** Owner, 2026-12-05 about 23:30Z, answering "What page should Founder B's new dedicated inbox tab (tab 2) show?" in the session working on the relayed "Messenger M1 & M2" brief (issue #340, PR #341).

## Decision

The owner chose "Persistent Marketplace inbox" over the recommended "Facebook home + pop-up". The option read: "Changes D70. Tab 2 loads /marketplace/inbox/ once and keeps it open, with no reloads by the watcher. The risk on that page after the two blocks is unknown." The question named the 2026-12-04 blocks on that page (lesson 1).

As built (#340):
- Inbox work runs in a tab of its own, and listing work in another, inside the same persistent profile. Worker setting: `META_LISTER_INBOX_TAB` = `off` | `all` | account ids. It is first scoped to the Pilot Dealer account.
- That tab loads `/marketplace/inbox/` once, when the tab is new or not on Facebook at all. The tab is never reloaded while it is on Facebook. Parking happens at most once per 30 minutes per account, and a block, challenge or sign-out stops it until the worker restarts. `META_LISTER_INBOX_PARK=off` keeps the two tabs but loads nothing.
- Reading and answering still go through D70's Messenger pop-up. The pop-up reader moves its tab to Facebook's home page, so after the first read the tab shows home. Reading on the parked page itself is the reply-integration step, which waits for the M2 measurements.
- Changed by #356 (owner direction 2026-12-07 about 01:16Z, priority 1: stop the inbox tab from leaving its messaging surface): the pop-up reader and the reply now work through the pop-up on whatever Facebook page the tab is on, the Marketplace inbox page included, and load nothing. The inbox tab stays on `/marketplace/inbox/` through reads and chat-box replies. A reply to a thread with its own address (`fb:<item>:<digits>`) still loads `/messages/t/<id>/`, and parking still never reloads a tab that is on Facebook. Live on Pilot Dealer (`ed68fff`, 2026-12-07) the tab still leaves the page after a read: open in #374.

This narrows D70 for the accounts listed in `META_LISTER_INBOX_TAB`. It changes nothing else in D69 or D70: a blocked account stays paused, and there is no fast timer.

The owner's other answers in the same exchange:
- Read-only log access to the box and the cloud: yes.
- Install when the checks are green: yes.
- Pause inbox reads during the controlled test: yes. Resume them right after.
