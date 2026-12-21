// copied from cloudhost:~/meta-lister-pilot/job.mjs 2026-12-04, sanitized; review before running
const base = process.env.META_LISTER_CLOUD_URL, h = { authorization: "Bearer " + process.env.T, accept: "application/json" };
for (const id of process.argv.slice(2)) { const r = await fetch(base + "/v1/admin/jobs/" + id, { headers: h }); const j = await r.json(); const x = j.job ?? j; console.log(id, x.kind, x.state, JSON.stringify(x.result).slice(0, 3000)); }
