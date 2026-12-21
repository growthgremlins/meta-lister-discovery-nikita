// copied from cloudhost:~/meta-lister-pilot/jtext.mjs 2026-12-04, sanitized; review before running
const base = process.env.META_LISTER_CLOUD_URL, h = { authorization: 'Bearer ' + process.env.T, accept: 'application/json' };
const j = await (await fetch(base + '/v1/admin/jobs/' + process.argv[2], { headers: h })).json(); const x = j.job ?? j;
console.log(x.state, '|', JSON.stringify(x.payload ?? x.params ?? x).match(/"text":"((?:[^"\\]|\\.)*)"/)?.[1] ?? Object.keys(x).join(','));
