# D68: The full live view shows the whole browser window, and take control works on all of it (amends D44)

- **ID:** D68
- **Date:** 2026-12-04
- **Status:** Current
- **Status in the original record:** not given in the table (row has no status column)
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D68; added in commit 2a5eb15 (2026-12-04).

## Decision

**The full live view shows the whole browser window, and take control works on all of it (amends D44).** Owner direction, 2026-12-04, in summary: the browser view shows only the Facebook page, not the browser UI or the desktop; a full view is wanted. As built: a full view of a box whose worker can do it shows the account's own screen on the box (the browser window with tabs and address bar, Chrome's own dialogs, the extension's panel), read from the account's X display; thumbnails stay pictures of the page. With take control, the pointer and keys go to that screen, so the admin can use the address bar and is no longer limited to Facebook pages (D44's blank picture off Facebook does not exist in this view). Unchanged from D44: admins only, the audited hold, control only while no job runs, 10 and 30 minute limits, nothing stored, nothing typed is logged. This reading of "full view" as including control of the browser's own part is Claude's; the owner asked for the view. Characters the box's US keyboard does not have are put into the focused page as text and are left out in the address bar. Doc: `docs/ops/LIVE_VIEW.md`.
