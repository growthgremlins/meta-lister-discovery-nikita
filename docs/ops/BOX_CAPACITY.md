# Box capacity history: how to read it for hardware sizing

The cloud keeps a history of each dealership box's memory and load, taken from the heartbeats the box already sends. It
needs no change on the box: every worker already deployed works, the G10 included.

## What is stored

- At most **one sample every 5 minutes per box** (table `device_stats`, migration 0033). The first heartbeat the cloud
  sees after it starts is stored at once.
- Each sample holds the **lowest free memory** and the **highest one-minute load** seen in the heartbeats since the
  previous sample (a box beats about every 10 seconds, so a short peak is not lost), plus:
  - `host_total_mb`: the box's memory (decimal megabytes, as the worker reports it);
  - `worker_rss_mb` and `busy_accounts`: the highest values in the span, when the worker sends them;
  - `browsers_running`: the most accounts with a running browser in one heartbeat of the span.
- Only numbers are stored. No account name, account id or anything else from the heartbeat's accounts list.
- A heartbeat without stats, or with stats that are not believable (not a number, negative, infinite, out of range, more
  free memory than the box has), stores nothing. The heartbeat is accepted anyway.
- Samples older than **90 days** are deleted by a small sweep the cloud runs at start and then once a day.

## Where to see it

- **Devices page** (`/admin/devices`), the "Memory and load" section, three lines per box:
  - `Memory free now: X GB of Y GB`: from the last heartbeat.
  - `Lowest free memory: last 24 h X GB, last 7 days X GB`: the smallest `host_free_mb` of the stored samples.
  - `Busiest: N browsers running at once, load L (last 7 days)`.
  - "not enough data yet" means the box has no sample in that span (never connected, or its heartbeats carry no stats).
- **Diagnostics bundle**, on each device: `host_free_low_24h_mb`, `host_free_low_7d_mb`, `busiest_browsers_7d`,
  `busiest_load_7d`.
- **Admin JSON** for the sizing analysis, platform admins and the admins of that box's tenant (operators get 403, another
  tenant's box 404): `GET /v1/admin/devices/:id/stats?days=1..90` (default 7). It returns
  `{ device_id, days, samples: [{ at, host_free_mb, host_total_mb, load1, worker_rss_mb, busy_accounts, browsers_running }] }`,
  oldest first.

## How to read the numbers

"Free memory" is what the operating system reports as free (`os.freemem()` inside the box). On Linux that counts the file
cache as used, so the real room is a little larger than shown; the **lowest** value over days is the conservative one and
is the number to size by.

1. Let the box run its real workload (all accounts with browsers open, posting and inbox reads) for several days.
2. Look at the **7-day lowest free memory**. Headroom = that number. A box is comfortable when the lowest free memory
   stays above roughly **15 to 20 % of its total** (about 2.5 to 3 GB on a 16 GB box); below about **1 GB** the box is
   close to swapping or killing browsers.
3. Compare with **browsers running at once**. Divide (total memory minus the lowest free memory) by the busiest number
   of browsers to get a rough memory cost per running browser. Multiply by the number of accounts a box must hold to
   see what a smaller box could carry. Real Facebook pages are unmeasured (the G10 W2g measured 253 to 348 MiB per
   headed account on test pages only), so use these numbers, not that estimate, once Facebook accounts run.
4. **Load** is the one-minute load average. Read it against the CPU's thread count: a busiest load above the thread count
   (4 on the Ryzen 5 3500U) for long stretches means the CPU is the limit, not memory. One short spike is not a limit.
5. Only decide a smaller box can do when a full week that included the busiest day (heavy posting, many replies) shows
   both a comfortable lowest free memory and a load well under the thread count. A box that was mostly idle in the span
   proves nothing; check `browsers_running` in the JSON to see that it really ran its accounts.

## Limits

- The sampling state between two stored samples is kept in the cloud's memory. A cloud restart loses at most the peaks of
  the last 5 minutes. A database error on storing a sample does not lose the peak: it is kept and stored by the next
  heartbeat.
- Samples are per box, so a dealership with two boxes shows two lines.
- This is a measurement aid for the hardware decision, not an alert; nothing is switched off or restarted because of it.
