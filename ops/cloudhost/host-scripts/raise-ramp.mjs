// copied from cloudhost:~/meta-lister-pilot/raise-ramp.mjs 2026-12-04, sanitized; review before running
// Changed from the host copy: the acceptance reference is an argument (the host copy quoted one owner approval of
// 2026-12-03). Usage: bash dash.sh raise-ramp.mjs <account_id> <day-1 CREATE_LISTING> "<owner approval, quoted>"
const [acc, n, acceptanceRef] = process.argv.slice(2);
if (!acc || !n || !acceptanceRef) { console.error("usage: bash dash.sh raise-ramp.mjs <account_id> <n> \"<owner approval>\""); process.exit(2); }
const base = process.env.META_LISTER_CLOUD_URL, h = { authorization: "Bearer " + process.env.T, "content-type": "application/json", accept: "application/json" };
const call = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: h, body: b ? JSON.stringify(b) : undefined }); return [r.status, await r.json()]; };
const [, cur] = await call("GET", `/v1/admin/pilot/policies/${acc}`);
const ramp = cur.daily_ramp.map((d, i) => (i === 0 ? { ...d, CREATE_LISTING: Number(n) } : d));
const [s1, p1] = await call("PATCH", `/v1/admin/pilot/policies/${acc}`, { daily_ramp: ramp });
console.log("patch", s1, p1.mode ?? JSON.stringify(p1).slice(0, 300));
const [s2, p2] = await call("POST", `/v1/admin/pilot/policies/${acc}/unattended-on`, { acceptance_ref: acceptanceRef });
console.log("on", s2, JSON.stringify({ mode: p2.mode, eff: p2.unattended_effective, day1: p2.daily_ramp?.[0], hours: p2.active_hours, gap: p2.create_gap_minutes, activated_at: p2.activated_at, err: p2.error }));
