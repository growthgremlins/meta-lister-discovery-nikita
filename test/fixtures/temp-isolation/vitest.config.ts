import { defineConfig } from 'vitest/config';
import base from '../../../vitest.config.js';

// The repo's real test setup (global setup and setup files) with one tiny fixture as the only test file. Started only by
// test/harness.temp-isolation.test.ts, as a second test run on the same PC.
export default defineConfig({ ...base, test: { ...base.test, include: ['test/fixtures/temp-isolation/*.fixture.ts'] } });
