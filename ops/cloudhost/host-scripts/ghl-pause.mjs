// copied from cloudhost:~/meta-lister-pilot/ghl-pause.mjs 2026-12-04, sanitized; review before running
// Changed from the host copy: the dealership id, the GHL link id and the reason are arguments (the host copy had
// them written in). Usage: bash dash.sh ghl-pause.mjs <dealership_id> <ghl_link_id> "<reason>"
const [D, L, reason] = process.argv.slice(2);
if (!D || !L || !reason) { console.error("usage: bash dash.sh ghl-pause.mjs <dealership_id> <ghl_link_id> \"<reason>\""); process.exit(2); }
const base = process.env.META_LISTER_CLOUD_URL, h = { authorization: "Bearer " + process.env.T, "content-type": "application/json", accept: "application/json" };
const call = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: h, body: b ? JSON.stringify(b) : undefined }); return [r.status, await r.json().catch(() => null)]; };
const [s, b] = await call("POST", `/v1/admin/ghl/links/${L}/pause`, { reason });
console.log("pause", s, b?.state, b?.write_mode);
const [s3, b3] = await call("GET", `/v1/admin/ghl/dealerships/${D}/availability`);
console.log("availability", s3, JSON.stringify(b3).slice(0, 200));
