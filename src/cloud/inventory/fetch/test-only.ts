/*
 * The one way to let the inventory fetcher reach loopback (127.0.0.0/8, ::1): pass this exact symbol as
 * `allowLoopbackForTests`. It is a unique symbol, so it cannot come out of JSON, a database row, a config file or the
 * environment, and a look-alike string, boolean or object makes createSafeFetcher throw. Only tests import this file;
 * the package index does not re-export it, and a test fails if any other production module mentions it.
 */
export const LOOPBACK_FOR_TESTS: unique symbol = Symbol('inventory-fetch-loopback-for-tests');
