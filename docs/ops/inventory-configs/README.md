# Inventory source configs

Ready-made configs for the `website_json` inventory adapter (`src/cloud/inventory/extract/adapters/json`), one per
website platform. A config holds site-relative paths only, so the same file serves every dealership on that platform;
the dealership's own address is the source's base URL, set when the source is created.

## `dealer-com.json` (Dealer.com sites)

**What it reads.** Dealer.com listing pages carry the inventory as data inside the page: a script assigns one JSON
object per widget, `DDC.WS.state['ws-inv-data']['inventory-data-bus2'] = {…};`. The adapter asks for the listing page
as HTML, finds the marker text `DDC.WS.state['ws-inv-data']['inventory-data-bus` (the widget number after it, bus1,
bus2 and so on, differs between pages and sites), and reads the first complete JSON value that follows. The page's
scripts are never run. The marker is deliberately that long: the line before it,
`DDC.WS.state['ws-inv-data'] = DDC.WS.state['ws-inv-data'] || {};`, must not match.

**Paging.** `/all-inventory/index.htm?start={offset}`, 24 vehicles per page. `WIS.inventory` is the page's vehicles
and `WIS.pageInfo.totalCount` the whole inventory's count; the run ends when it has read that many, and is incomplete
(PARSE_FAILED) if the pages end sooner. `maxPages` 100 covers 2,400 vehicles; with 2 seconds between requests a
633-vehicle inventory is 27 requests, about a minute.

**How it was derived.** From one real listing page saved on 2026-12-01 (633 vehicles, page 1 of 27; 18 new and 6 used
vehicles on it). The adapter with this config was run over that saved page: 24 of 24 vehicles read with VIN, stock
number, year, make, model, trim, condition, price, colours, description, photos and vehicle page. A trimmed copy of
the page is the test fixture (`test/fixtures/inventory/dealer-com`, `test/inventory.extract-json-embedded.test.ts`).
Only that one page was read. The `?start=` paging, the 24 page size on other sites, and pages 2 to 27 have not been
read through this adapter yet.

**Fields.**

| Field | Where in one vehicle | Note |
|---|---|---|
| vin, stockNumber, year, make, model, trim | the keys of the same name | as the site writes them ("LEXUS") |
| condition | `condition`, else `type` | "New" is NEW, "Pre-Owned" / "used" is USED, anything with "certified" is CERTIFIED |
| mileage | `trackingAttributes[name=odometer].value` ("32033"), else `attributes[name=odometer].value` ("32,033 miles") | absent for new vehicles, see the gaps |
| priceCents | `pricing.dprice[typeClass=internetPrice].value`, else `trackingPricing.internetPrice` | the price with the documentary fee, the final price the website prints (owner decision 2026-12-02, night); see below |
| exteriorColor, interiorColor | `trackingAttributes[name=…].value`, else `attributes[name=…].value` | the site's own colour name ("Eminent White Pearl") |
| description | `attributes[name=comments].value` | HTML line breaks become spaces; the text is one paragraph |
| features | `packages` | a list of package names; 1 of the 24 vehicles had one |
| photos | `images[].uri`, in page order | the first 20; see the gaps |
| sourceUrl | `link` | site-relative, resolved on the dealership's host |

**Which price, and how to change it.** The config reads the price **with the documentary fee**. This is the number
the website prints as the final price: "Net Price" on a used vehicle, "Advertised Price" on a new one. In the page
data both are the line `internetPrice`.

This is the owner's decision of 2026-12-02, late: always add the 225 documentary fee into the price. Earlier the same
day the decision was "no documentary fee", and the config read the asking price. That decision was replaced the same
night. The fee is now always in the price.

The page shows several price lines per vehicle (`pricing.dprice`). Two real examples:

- The used GX 460 shows THE RIGHT PRICE $52,828, Documentary Fee $225, Net Price $53,053. The config reads the Net
  Price line, so 5305300 cents.
- The new Tundra shows Advertised Price $53,337. The config reads that line, so 5333700 cents.

If a vehicle has no `internetPrice` line, the config reads `trackingPricing.internetPrice`, which holds the same
number.

The config never reads `askingPrice` (the price before the fee). A vehicle with no price with the fee is left without
a price. The asking price is not used in its place, and the fee is never added by arithmetic. A price of "0",
"PLEASE_CALL" or no price at all also leaves the price missing; nothing is filled in.

Other lines exist: `msrp`, and `SIFRule` ("Discounted Advertised Price", after offers that may be conditional, on some
new vehicles). To list a different price for one dealership, change `fields.priceCents` in that dealership's copy of
the config (on the source's page, in the extra settings). The entries are tried in order and the first one with a
usable price wins. Changing the price for every new Dealer.com source means changing `dealer-com.json` here, which
needs a new owner decision.

**Photos.** Every one of the 634 images on the page read is marked `provider: "ACTUAL_PHOTO"`, so the config has no
filter by provider: there was no stock or placeholder image to tell apart. If a site turns out to list stock images
under another provider value, that needs a look at such a page first (the photo list cannot filter by a property
today).

**In-transit vehicles.** Dealer.com lists vehicles that are still on their way from the factory among the ones in
stock. Such a record has `"status": "in_transit_at_factory"` (`statusInt` 13) where an in-stock one has `"live"`
(`statusInt` 1), and it has no `stockNumber` and no odometer yet. Evidence: the Pilot Toyota of Fairview listing page
`/all-inventory/index.htm?start=600` read on 2026-12-02, where all 24 records were in transit this way; a trimmed copy
is the fixture `test/fixtures/inventory/dealer-com-in-transit`. `in_transit_at_factory` is the only in-transit value
seen; another value (in transit at port, say) reads as UNKNOWN until it is added to the map.

The config maps it with `"availability": "status"` in `fields` and
`"availabilityValues": { "in_transit_at_factory": "IN_TRANSIT" }`. `availabilityValues` replaces the generic
availability words for this source only: only the texts it names count (compared trimmed and without case); any other
text is UNKNOWN. Other sources and other source types read availability exactly as before.

What the sync does with an in-transit record that has a valid VIN:

- it is kept as a vehicle with the status **In transit**, even without a stock number or mileage, and is never In
  stock. A record without a valid VIN is still held as a data issue;
- the listing planner and auto-assign never pick it, and staff cannot publish it (`VEHICLE_IN_TRANSIT`). A queued
  create is cancelled. A listing already live (a vehicle that went back to in transit) is left as it is, never retired
  or updated by itself, and flagged on the Vehicles and Listings pages so staff decide;
- the next complete run that shows the record without the marker makes it **In stock** (its stock number is filled in
  then). An arrived record that still lacks facts stays In transit with the issue `ARRIVED_INCOMPLETE`;
- the source page's run counts show **In transit** apart from **Data issues**; the Vehicles page and the Inventory
  page can be filtered to in-transit vehicles.

**Applying it to a source made before this change** (the live Pilot Dealer source was made from the older config): on the
source's page, in the extra settings, add `"availability": "status"` inside `fields` and add
`"availabilityValues": { "in_transit_at_factory": "IN_TRANSIT" }` next to `fields`, then save. The next run reads the
in-transit vehicles. A source made from the "Dealer.com website" type after this change gets both already.

**Known gaps and open items.**

1. **New vehicles have no mileage.** The page carries no odometer reading for a new vehicle (18 of 24 on the page
   read), so its mileage is missing. The reader does not put 0 there, because the site did not say 0. The owner decided
   on 2026-12-02 that these vehicles are listed with 0 miles. A source created on the dashboard from the "Dealer.com
   website" type therefore starts with the sync rule "List new vehicles that have no mileage on the website" turned on
   (`listNewWithoutMileage`). Staff can turn it off under Sync rules on the source's page. The rule is off by default
   for every other source, and a source made with this config by another route (the API, or pasting the config by
   hand) does not get it: turn it on there by hand. With the rule off, the listing planner holds a new vehicle without
   a mileage (`MILEAGE_MISSING`). A used vehicle without a mileage is always held.
2. **Only one availability word is mapped: in transit.** See "In-transit vehicles" above. In-stock vehicles show
   `status: "live"`, which the map does not name, so it reads as UNKNOWN (as a missing availability did before) and the
   vehicle is handled as in stock. A vehicle that leaves the site is seen by its absence from the next complete run.
3. **Photos are on another host** (`pictures.dealer.com`) than the dealership's site. The reader keeps the addresses;
   whatever downloads the photos has to be allowed that host for the source.
4. **At most 20 photos per vehicle** are kept (the normalizer's limit, in page order); the vehicles on the page read
   have 21 to 40.
5. **The description is one paragraph.** The site's `<br>` line breaks become spaces (the shared description rule
   collapses all whitespace), so bullet lists in dealer comments run together.
6. **`/all-inventory/index.htm` is the address on the site read.** A Dealer.com site that keeps its all-inventory
   listing elsewhere (`/new-inventory/index.htm` and `/used-inventory/index.htm` are common) needs the endpoint changed
   in its copy of the config. One source reads one listing address.
7. **No "call for price" vehicle was on the page read.** That case is covered in the tests with an edited record
   (internetPrice "0", askingPrice "PLEASE_CALL"), not observed on a real page through this adapter. The config reads
   the "0", so the reason staff see is "a price of 0 is a placeholder, not a price".
8. Features from `packages` are package names, not a full equipment list; most vehicles have none.

## Path language (for writing another config)

A dot path names a value inside one JSON document: keys separated by dots (`WIS.pageInfo.totalCount`), `[n]` for the
n-th entry of a list (`media.photos[0]`), and `[key=value]` for the first entry of a list of objects whose property
`key` reads `value` (`trackingAttributes[name=odometer].value`). The value in a filter may hold letters, digits, `_`
and `-`, no spaces, and is compared as text. A field in `fields` is one path or a list of up to four, tried in order:
the first that gives a usable value is taken; if none does the field is missing and the evidence names the first path
that held something unusable.

`embedded: { "after": "<text>" }` makes the endpoint an HTML page: the document is the first complete JSON object or
list that starts after the first occurrence of `<text>` in the page. Without `embedded` the endpoint must answer JSON.
