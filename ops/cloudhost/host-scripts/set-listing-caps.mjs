// copied from cloudhost:~/meta-lister-pilot/set-listing-caps.mjs 2026-12-04, sanitized; review before running
// Sets the two per-account daily limits on a dealership Listing policy through the dashboard form (no API exists).
// Every other field is re-submitted exactly as the page shows it. Token stays in this process; nothing secret printed.
const [dlr, cap] = process.argv.slice(2);
const base = process.env.META_LISTER_CLOUD_URL, cookie = "ml_staff=" + process.env.T;
const page = await (await fetch(`${base}/admin/policies/${dlr}`, { headers: { cookie } })).text();
const formHtml = page.split("<form").find((f) => f.includes("daily_create_cap_per_account"));
if (!formHtml) { console.log("form not found"); process.exit(1); }
const form = new URLSearchParams();
for (const m of formHtml.matchAll(/<input\b[^>]*>/g)) {
  const name = /name="([^"]*)"/.exec(m[0])?.[1]; if (!name) continue;
  form.set(name, /value="([^"]*)"/.exec(m[0])?.[1] ?? "");
}
for (const m of formHtml.matchAll(/<select\b[^>]*name="([^"]*)"[^>]*>([\s\S]*?)<\/select>/g)) {
  const sel = /<option\b[^>]*value="([^"]*)"[^>]*\bselected/.exec(m[2]) ?? /<option\b[^>]*value="([^"]*)"/.exec(m[2]);
  form.set(m[1], sel?.[1] ?? "");
}
const show = () => Object.fromEntries([...form].filter(([k]) => k !== "csrf"));
console.log("before", JSON.stringify(show()));
if (cap !== undefined) {
  form.set("daily_create_cap_per_account", cap); form.set("ramp_initial_daily_cap", cap);
  const r = await fetch(`${base}/admin/policies/${dlr}`, { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: form });
  console.log("post", r.status, r.headers.get("location"), "sent", JSON.stringify(show()));
}
