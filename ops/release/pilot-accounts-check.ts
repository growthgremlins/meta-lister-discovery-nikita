import { isSafeId } from '../../src/shared/ids.js';
import { MAX_PILOT_LIST } from './release-blocks.js';

/*
 * pil-4b: the cloud's pilot accounts (pil-4a, ~/meta-lister-pilot/cloud.env on cloudhost) and the worker's (the pilot
 * drop-in, 20-pilot-facebook.conf) must name the same accounts. Neither process can see the other's settings, so this
 * pure check compares the two texts an operator copies next to each other (docs/ops/PILOT_RELEASE.md, "Pilot list
 * check"). It reads ONLY the two pilot settings; any other line, however secret, is skipped and never printed. Account
 * ids are not secrets and are printed so a mismatch can be fixed.
 */

const SINGLE = 'META_LISTER_PILOT_FACEBOOK_ACCOUNT';
const LIST = 'META_LISTER_PILOT_FACEBOOK_ACCOUNTS';

export interface PilotSide {
  /** The effective accounts: the list, or the one account, or none. */
  accounts: string[];
  problems: string[];
}

/**
 * The pilot accounts a settings text names. Lines are `NAME=value` (an env file) or `Environment=NAME=value` (a systemd
 * unit or drop-in); comments and blank lines are skipped, the last assignment of a name wins (as in systemd and in an
 * env file). A RELEASE.json is read through its pilot block's drop-in text.
 */
export function pilotAccountsIn(text: string, label: string): PilotSide {
  let body = text;
  if (text.trimStart().startsWith('{')) {
    let pilotText: unknown;
    try {
      pilotText = (JSON.parse(text) as { pilot?: { text?: unknown } }).pilot?.text;
    } catch {
      return { accounts: [], problems: [`${label}: not readable JSON`] };
    }
    if (typeof pilotText !== 'string') return { accounts: [], problems: [`${label}: RELEASE.json has no pilot block`] };
    body = pilotText;
  }
  const values = new Map<string, string>();
  for (const raw of body.split('\n')) {
    let line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('Environment=')) line = line.slice('Environment='.length);
    if (line.startsWith('export ')) line = line.slice('export '.length).trimStart();
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const name = line.slice(0, eq).trim();
    if (name !== SINGLE && name !== LIST) continue;
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).trim();
    values.set(name, value);
  }
  const single = values.get(SINGLE) ?? '';
  const list = values.get(LIST) ?? '';
  const problems: string[] = [];
  if (single !== '' && list !== '') problems.push(`${label}: sets both ${SINGLE} and ${LIST} (it refuses to start)`);
  let accounts: string[] = [];
  if (list !== '') {
    accounts = list.split(',').map((p) => p.trim());
    const valid = accounts.length <= MAX_PILOT_LIST && accounts.every((id) => isSafeId(id) && id.startsWith('acc_')) && new Set(accounts).size === accounts.length;
    if (!valid) problems.push(`${label}: ${LIST} is not 1 to ${MAX_PILOT_LIST} different account ids separated by commas`);
  } else if (single !== '') {
    accounts = [single];
    if (!(isSafeId(single) && single.startsWith('acc_'))) problems.push(`${label}: ${SINGLE} is not one account id`);
  } else {
    problems.push(`${label}: names no pilot account (neither ${SINGLE} nor ${LIST} is set)`);
  }
  return { accounts, problems };
}

/** MATCH only when both sides are valid and name the same set of accounts (order does not matter). */
export function pilotAccountsCheck(workerText: string, cloudText: string): { ok: boolean; lines: string[] } {
  const worker = pilotAccountsIn(workerText, 'worker');
  const cloud = pilotAccountsIn(cloudText, 'cloud');
  const lines = [...worker.problems, ...cloud.problems];
  const onlyWorker = worker.accounts.filter((id) => !cloud.accounts.includes(id));
  const onlyCloud = cloud.accounts.filter((id) => !worker.accounts.includes(id));
  if (onlyWorker.length > 0) lines.push(`only the worker names: ${onlyWorker.join(',')}`);
  if (onlyCloud.length > 0) lines.push(`only the cloud names: ${onlyCloud.join(',')}`);
  const ok = lines.length === 0;
  lines.unshift(ok ? `MATCH: worker and cloud name the same ${worker.accounts.length} pilot account(s): ${[...worker.accounts].sort().join(',')}` : 'MISMATCH: the worker and the cloud pilot accounts differ');
  return { ok, lines };
}
