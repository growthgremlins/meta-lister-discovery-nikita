// Live GHL verification tool: see scripts/ghl/live-verify-lib.ts and docs/ops/GHL_PILOT.md.
// node --import tsx scripts/ghl/live-verify.ts <read|arm|crm-write|booking|conversation|cleanup|off> --data-dir ... --pit-file ...
// The conversation stage (issue #364) lives in scripts/ghl/live-verify-conversation.ts.
import { liveVerify } from './live-verify-lib.js';

const io = { out: (l: string) => process.stdout.write(`${l}\n`), err: (l: string) => process.stderr.write(`${l}\n`) };
liveVerify(process.argv.slice(2), io).then(
  (r) => {
    process.exitCode = r.code;
  },
  (err: unknown) => {
    process.stderr.write(`FAILED: ${String((err as Error)?.message ?? 'unknown error').slice(0, 300)}\n`);
    process.exitCode = 1;
  },
);
