# D67: A listing does not show the same shot twice

- **ID:** D67
- **Date:** 2026-12-04
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D67; added in commit 56a9144 (2026-12-03).

## Decision

**A listing does not show the same shot twice.** Owner direction, 2026-12-04, in summary: the Tundra post repeated an angle in its first 2 images, which happens often because the cover and the second photo are nearly the same; photos should not be duplicated. Seen in our own copies of that vehicle's photos: photo 1 is the dealer's promotional picture made from photo 2 (the same cut-out of the truck on a storefront, with banners), and both got the new background. As built: for a vehicle with a background setting the cloud asks a vision model once whether its first two photos show the same shot; when they do, photo 2 is left out of the listing (unticked in the Store's picker) and only photo 1 gets the background; when they do not, nothing changes. Only photos 1 and 2 are compared. Setting `META_LISTER_PHOTO_DUPLICATE_CHECK=enabled`; it spends the owner's model key, one small call per vehicle.

## Notes and precedence

2026-12-04, owner in the box-2 live-run session, summarized above
