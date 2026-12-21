import path from 'node:path';
import { explainFetchError } from './lib/pilot-api.js';
import { runPilotSeed, SeedEnvSchema, SeedError, type SeedEnv, type SeedReport } from './lib/pilot-seed.js';

// Pilot seed: tenant, dealership, staff users, testmarket test users, a pairing code, and (once the box is paired) one
// testmarket account per test user. Safe to run again at any time. From the repo root:
//   node --import tsx scripts/pilot-seed.ts [--new-pairing-code]
// Settings come from the environment (on the pilot PC: . .\scripts\pilot-env.ps1 -AskPasswords).
// Passwords are only read from the environment: never written to disk, never printed.
const raw: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) if (value) raw[key] = value;
if (!raw['PILOT_STATE_FILE']) raw['PILOT_STATE_FILE'] = path.join(path.resolve(raw['CLOUD_DATA_DIR'] ?? 'data/cloud'), 'pilot-seed.json');

const parsed = SeedEnvSchema.safeParse(raw);
if (!parsed.success) {
  console.error('Missing or invalid settings. On the pilot PC load them with: . .\\scripts\\pilot-env.ps1 -AskPasswords');
  for (const issue of parsed.error.issues) console.error(`  ${issue.path.join('.') || 'settings'}: ${issue.message}`);
  process.exit(2);
}
const settings: SeedEnv = parsed.data;

try {
  print(await runPilotSeed(settings, { newPairingCode: process.argv.includes('--new-pairing-code') }), settings);
} catch (err) {
  const hint = err instanceof SeedError ? err.message : explainFetchError(err);
  if (!hint) throw err;
  console.error(hint);
  process.exit(1);
}

function print(report: SeedReport, s: SeedEnv): void {
  const was = (created: boolean) => (created ? 'created' : 'already there');
  console.log(`Tenant       ${report.tenant.tenant_id} (${was(report.tenant.created)})`);
  console.log(`Dealership   ${report.dealership.dealership_id} (${was(report.dealership.created)})`);
  for (const staff of report.staff) console.log(`Staff        ${staff.email} ${staff.role} (${was(staff.result === 'created')})`);
  for (const user of report.testmarketUsers) console.log(`testmarket   ${user.username} (${was(user.result === 'created')}); a TEST user on the owned test app`);
  if (report.device) console.log(`Box          ${report.device.device_id} "${report.device.name}", last seen ${report.device.last_seen_at ?? 'never'}`);
  else console.log('Box          not paired yet');
  for (const account of report.accounts) {
    console.log(`Account      ${account.account_id} ${account.external_handle} ${account.status} ${account.platform_base_url} (${was(account.created)})`);
  }
  for (const warning of report.warnings) console.log(`WARNING      ${warning}`);
  if (report.pairingCode) {
    console.log('');
    console.log(`PAIRING CODE ${report.pairingCode.code}  (works once, until ${report.pairingCode.expires_at})`);
    console.log(`Pair the box with it: docs/ops/PILOT_CLOUD.md, "On the G10 VM". Cloud ${new URL(s.PILOT_CLOUD_URL).origin}, box name ${s.PILOT_DEVICE_NAME}.`);
  }
}
