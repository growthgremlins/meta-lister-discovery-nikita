// TESTS ONLY (test/e2e.pilot-rehearsal.test.ts). A module resolve hook registered only by
// pilot-rehearsal-cloud-entry.mjs: every import of the compiled inventory fetcher package
// (dist/cloud/inventory/fetch/index.js) gets pilot-rehearsal-fetch-wrapper.mjs instead, which wraps the real package.
const WRAPPER = new URL('./pilot-rehearsal-fetch-wrapper.mjs', import.meta.url).href;
const FETCH_INDEX = /\/dist\/cloud\/inventory\/fetch\/index\.js$/;

export async function resolve(specifier, context, nextResolve) {
  const result = await nextResolve(specifier, context);
  if (context.parentURL === WRAPPER || !FETCH_INDEX.test(result.url.split('?')[0])) return result;
  return nextResolve(WRAPPER, context);
}
