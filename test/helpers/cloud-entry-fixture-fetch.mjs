// TESTS ONLY (test/pilot.cloud-entry.test.ts). A module resolve hook: every import of the inventory fetcher package
// (src/cloud/inventory/fetch/index.ts) gets test/helpers/cloud-entry-fixture-fetch.ts instead, which wraps the real
// fetcher so it reaches our fixture dealer sites on 127.0.0.1. It is registered only by
// test/helpers/cloud-entry-with-fixture-sites.ts, so it acts only when that launcher is the program being run.
// Production code (src/cloud/main.ts included) has no switch for this: no setting or environment variable opens
// loopback in a cloud started the normal way (test/pilot.cloud-entry.test.ts checks it).
const WRAPPER = new URL('./cloud-entry-fixture-fetch.ts', import.meta.url).href;
const FETCH_INDEX = /\/src\/cloud\/inventory\/fetch\/index\.(ts|js)$/;

export async function resolve(specifier, context, nextResolve) {
  const result = await nextResolve(specifier, context);
  if (context.parentURL === WRAPPER || !FETCH_INDEX.test(result.url.split('?')[0])) return result;
  // Resolved through the rest of the chain, so tsx sets the format it needs to load a .ts file.
  return nextResolve(WRAPPER, context);
}
