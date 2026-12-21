# Store source probe fixtures (str-1-store-source-check, str-2-probe-ddc-siteid)

Local, hand-written pages for `test/store-source.probe.test.ts`. They imitate only the markers that the Store build
(DREIDAS/dreidas-market-lister 0d14a5c, 1.3.0) and the probe look for. They are not copies of any dealer's site.
The VIN and names are made up. Every page loads `/__spy.js`, which reports any click, key, pointer, wheel, touch or
input event back to the test server, so the test can prove that the probe sends no input.

| File | Served with | Imitates | Expected verdict |
| --- | --- | --- | --- |
| `dealercom-vdp.html` | 200 | Dealer.com vehicle page (`ws-vehicle-title` widget, `DDC.dataLayer.vehicles[0]`, pictures.dealer.com image) | ACCESSIBLE_VDP |
| `dealercom-vdp-no-vehicle.html` | 200 | Dealer.com vehicle widget without a dataLayer vehicle (the Store shows its button, the click fails) | NOT_A_VEHICLE_PAGE |
| `dealercom-vdp-no-site-id.html` | 200 | Dealer.com vehicle widget and dataLayer VIN, but no `DDC.siteSettings.siteId` (the Store reads no siteId as not Dealer.com and mounts no button) | NOT_A_VEHICLE_PAGE |
| `dealerinspire-vdp.html` | 200 | DealerInspire car page (config script plus a schema.org Car whose VIN ends the URL) | ACCESSIBLE_VDP |
| `dealeron-item.html` | 200 | DealerOn vehicle page (`pageType` "item": Store 1.3.0 mounts no button there) | NOT_A_VEHICLE_PAGE |
| `akamai-denied.html` | 403 (and 200) | Akamai "Access Denied" page with a reference number | BLOCKED |
| `too-many.html` | 429 | Rate-limit page | BLOCKED |
| `challenge.html` | 403 | Bot challenge interstitial ("Just a moment...", challenge form) | CHALLENGE |
| `dealercom-srp.html` | 200 | Dealer.com results page (`ws-inv-listing`) | NOT_A_VEHICLE_PAGE |
| `plain.html` | 200 | Ordinary page with no dealer platform marker | NOT_A_VEHICLE_PAGE |
| `unavailable.html` | 503 | "Service Unavailable" page (the Store's regression check reads 503 as a bot check) | BLOCKED |
| `dealercom-vdp-with-srp.html` | 200 | Dealer.com vehicle page that also carries a `ws-inv-listing` widget (the Store checks results first) | NOT_A_VEHICLE_PAGE |
| `self-reload.html` | 200 | Interstitial that loads another page by itself (`location.replace`) | CHALLENGE |

The test server also answers two addresses with an HTTP redirect and no page of its own: `/moved-same-site` (301 to
the fixture vehicle page on the same server) and `/moved-away` (302 to the same page on a second local server). Both
must give NOT_A_VEHICLE_PAGE, because the final address is not the approved one.
