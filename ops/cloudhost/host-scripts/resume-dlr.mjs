// copied from cloudhost:~/meta-lister-pilot/resume-dlr.mjs 2026-12-04, sanitized; review before running
const base = process.env.META_LISTER_CLOUD_URL, h = { authorization: "Bearer " + process.env.T, "content-type": "application/json", accept: "application/json" };
// Changed from the host copy: the dealership id and the reason are arguments (the host copy had one dealership and one
// 2026-12-04 reason written in). Usage: bash dash.sh resume-dlr.mjs <dealership_id> "<reason>"
const [dealershipId, reason] = process.argv.slice(2);
if (!dealershipId || !reason) { console.error("usage: bash dash.sh resume-dlr.mjs <dealership_id> \"<reason>\""); process.exit(2); }
const r = await fetch(base + "/v1/admin/controls/resume", { method: "POST", headers: h, body: JSON.stringify({ scope: "DEALERSHIP", dealership_id: dealershipId, reason }) });
console.log(r.status, JSON.stringify(await r.json()).slice(0, 400));
