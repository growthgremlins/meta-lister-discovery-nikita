/*
 * The one way to let the agent's page fetcher reach loopback (127.0.0.0/8, ::1, localhost): pass this exact symbol as
 * `allowLoopbackForTests`. It is a unique symbol, so it cannot come out of the environment, a config file or a cloud
 * request, and a look-alike string, boolean or object makes the PageFetcher constructor throw. Only tests import this
 * file; main.ts and fetch-once.ts never do (a test checks that). It mirrors the cloud fetcher's own guard under
 * src/cloud/inventory/fetch, with a name of its own so that guard's "used by the fetcher only" check stays exact.
 */
export const AGENT_TEST_LOOPBACK: unique symbol = Symbol('inventory-agent-loopback-for-tests');
