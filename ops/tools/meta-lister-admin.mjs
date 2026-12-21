#!/usr/bin/env node
// Operator command line for the Dreidas cloud admin API (the dashboard has the same steps as pages).
// Prints JSON on stdout (login prints only the token). Never takes a password as an argument: "login" reads
// META_LISTER_ADMIN_PASSWORD or asks without showing what you type. Accounts are created for testmarket only, because the
// live Marketplace gates (O01, O02) have not passed, and add-account refuses an address on a real platform's site.
// A GHL token is read from a file (ghl-link-token --token-file), never from an argument, and is never printed.
import { readFileSync, statSync } from 'node:fs';
import { parseArgs } from 'node:util';

const USAGE = `Usage: node ops/tools/meta-lister-admin.mjs <command> [options]

Commands:
  login --email <email>          print a staff token (password from META_LISTER_ADMIN_PASSWORD, or asked)
  tenants                        dealer groups you may see, with their dealership counts
  setup-dealership --tenant <name> --dealership <name> [--timezone <IANA zone>]   (creates a NEW tenant)
  dealerships
  add-dealership --tenant-id <tenant_id> --dealership <name> [--timezone <IANA zone>]   (inside an existing tenant)
  pairing-code --dealership <dealership_id> --device-name <name>
  pairing-codes [--dealership <dealership_id>]   pending codes (a reference, never the code)
  revoke-pairing-code --id <pc_ reference>
  devices
  rename-device --device <device_id> --name <name>
  revoke-device --device <device_id>   also cancels its accounts' QUEUED jobs and flags the accounts
  add-account --device <device_id> --name <display name> --base-url <testmarket URL> --handle <username> [--no-auto-reply]
  accounts
  ready --account <account_id>
  rename-account --account <account_id> [--name <display name>] [--handle <username>]
  disable-account --account <account_id>
  enable-account --account <account_id>   it then waits as NEEDS_ATTENTION until marked ready
  move-account --account <account_id> --device <replacement device_id>   refused while a job is in flight or a sign-in is open
  reply-mode --account <account_id> --mode OFF|REVIEW|AUTO   REVIEW: each reply waits on the dashboard's Replies page
  sync-inbox --account <account_id> [--wait] [--timeout-s <seconds>]
  job --id <job_id> [--wait] [--timeout-s <seconds>]
  reconcile --id <job_id>        ask the worker to look whether an UNKNOWN job's effect exists (never resends)
  diagnose --dealership <dealership_id>   support bundle: computers, accounts, jobs, why QUEUED jobs wait (no secrets)

Sold vehicles (docs/ops/REPLY_REVIEW.md, "Sold follow-ups"). The buyer's name is staff-only: give it in a file to keep it
out of the shell history; it is never printed by mark-sold and never shown to other buyers:
  mark-sold --vehicle <vehicle_id> (--buyer-name-file <path> | --buyer-name <name>) [--lead <buyer lead_id>]
            [--account <selling account_id>]   records the sale once (a repeat returns the first), drafts the follow-ups
                                 for the other inquirers and asks for the retire through the planner's usual gates
  undo-sold --sale <sale_id>     the same local day only: back to IN_STOCK, unsent follow-ups cancelled
  sales [--dealership <dealership_id>]   the recorded sales, newest first
  send-follow-ups --sale <sale_id>   admins: Send all for one sale, within each account's hourly reply limit

GHL location links (one per dealership; the GHL admin API, /v1/admin/ghl):
  ghl-link-create --dealership <dealership_id> --location <GHL location id> --environment <sandbox|production>
  ghl-link-map --link <link_id> [--pipeline <id>] [--stage-new <id>] [--stage-engaged <id>] [--stage-booked <id>]
               [--stage-done <id>] [--calendar <id>] [--lead-ref-field <id>] [--opp-field <name>=<id> ...]
  ghl-link-token --link <link_id> --token-file <path>   sets or rotates the token; read from the file, never printed
  ghl-link-verify --link <link_id>   reads the location, pipeline, calendar and fields with the token (no writes)
  ghl-link-status --link <link_id> | --dealership <dealership_id>
  ghl-link-pause --link <link_id> --reason <text>
  ghl-link-resume --link <link_id>

The Facebook pilot accounts (tenant admins only; the cloud runs with META_LISTER_PILOT_FACEBOOK_ACCOUNT or, for 1 to 3
accounts, META_LISTER_PILOT_FACEBOOK_ACCOUNTS; docs/ops/PILOT_FACEBOOK_GATE.md):
  pilot-preview --kind CREATE_LISTING --account <account_id> --vehicle <vehicle_id>
  pilot-preview --kind UPDATE_LISTING|RETIRE_LISTING --listing <listing_id>
  pilot-preview --kind SEND_REPLY --lead <lead_id> (--text-file <path> | --text <reply>)
                                 the exact payload and its sha256; creates no job
  pilot-approve --account <account_id> --kind <kind> --sha256 <payload_sha256> [--minutes <1-60, default 30>]
  pilot-request (same options as pilot-preview)   asks for the job; refused unless an approval of the same payload waits
  pilot-assign --account <account_id> --vehicle <vehicle_id> [--note <text>] [--allow-duplicate]
                                 lets that account list the vehicle (with the accounts setting, a create needs it);
                                 --allow-duplicate (a second account for one vehicle) is for platform admins, with --note
  pilot-unassign --id <assignment_id> [--note <text>]
  pilot-policy show --account <account_id>
  pilot-policy set --account <account_id> [--kinds <KIND,KIND|none>] [--ramp '<json list>'] [--replies-per-hour <n>]
                   [--active-hours HH:MM-HH:MM]   e.g. --ramp '[{"CREATE_LISTING":1},{"CREATE_LISTING":2}]': day 1, day 2,
                                 the last entry holds for later days; hours are in the dealership's time zone
  pilot-policy unattended-on --account <account_id> --acceptance-ref <text>   platform admins; needs the cloud setting
                                 META_LISTER_PILOT_UNATTENDED=enabled to take effect
  pilot-policy unattended-off --account <account_id> --reason <text>   back to SUPERVISED; queued unattended jobs wait

The assistant configuration (versions of the sales instructions, settings, examples and replays; docs/specs/ASSISTANT_CONFIG.md).
Give --global for the Dreidas configuration (platform admins write it) or --dealership for one dealership's override:
  assistant-config list (--global | --dealership <dealership_id>)
  assistant-config show --id <version_id>  |  show --dealership <dealership_id> --effective   (what replies use now)
  assistant-config create-draft (--global | --dealership <dealership_id>) --file <content.json> [--based-on <version_id>]
                                 [--from-training --source-ref <reviewed export name>]
  assistant-config diff --id <version_id> --to <version_id>
  assistant-config activate --id <version_id> --note <review note> [--approver <name>]
                                 a version from a training export needs --approver (Trainer D's approval)
  assistant-config rollback (--global | --dealership <dealership_id>) --current <version_id> --note <review note> [--approver <name>]
                                 --current names the version active now; if another one is, nothing moves (409), so a
                                 repeated command never goes back a second step

The dealership's assistant fields (owner decision D52; docs/ops/ASSISTANT_FIELDS.md): one global assistant serves every
dealership, which differs only by a few plain-text fields (dealership_name, dealership_city, dealership_address,
dealership_phone, dealership_website, hours, sender_role and up to 20 custom keys). Admins set them; staff read them:
  assistant-fields show --dealership <dealership_id>
  assistant-fields set --dealership <dealership_id> [--field key=value ...] [--clear key ...]

The cloud address comes from --cloud or META_LISTER_CLOUD_URL. Every command except login needs META_LISTER_ADMIN_TOKEN.
Exit codes: 0 ok, 1 the cloud refused or could not be reached, 2 usage, 3 --wait timed out, 4 the job ended but not VERIFIED.`;

const TERMINAL = new Set(['VERIFIED', 'FAILED', 'UNKNOWN', 'CANCELLED']);
// Real platforms' sites. A testmarket account pointed at one would send the box's browser there outside the gates.
const REAL_PLATFORMS = /(^|\.)(facebook\.com|fb\.com|messenger\.com|meta\.com|instagram\.com)$/i;

class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

function parse(argv) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        cloud: { type: 'string' },
        email: { type: 'string' },
        tenant: { type: 'string' },
        'tenant-id': { type: 'string' },
        dealership: { type: 'string' },
        timezone: { type: 'string' },
        'device-name': { type: 'string' },
        device: { type: 'string' },
        name: { type: 'string' },
        'base-url': { type: 'string' },
        handle: { type: 'string' },
        'no-auto-reply': { type: 'boolean' },
        account: { type: 'string' },
        id: { type: 'string' },
        wait: { type: 'boolean' },
        'timeout-s': { type: 'string' },
        link: { type: 'string' },
        location: { type: 'string' },
        environment: { type: 'string' },
        'token-file': { type: 'string' },
        pipeline: { type: 'string' },
        'stage-new': { type: 'string' },
        'stage-engaged': { type: 'string' },
        'stage-booked': { type: 'string' },
        'stage-done': { type: 'string' },
        calendar: { type: 'string' },
        'lead-ref-field': { type: 'string' },
        'opp-field': { type: 'string', multiple: true },
        reason: { type: 'string' },
        kind: { type: 'string' },
        vehicle: { type: 'string' },
        listing: { type: 'string' },
        lead: { type: 'string' },
        text: { type: 'string' },
        'text-file': { type: 'string' },
        sha256: { type: 'string' },
        minutes: { type: 'string' },
        note: { type: 'string' },
        'allow-duplicate': { type: 'boolean' },
        kinds: { type: 'string' },
        ramp: { type: 'string' },
        'replies-per-hour': { type: 'string' },
        'active-hours': { type: 'string' },
        'acceptance-ref': { type: 'string' },
        file: { type: 'string' },
        to: { type: 'string' },
        approver: { type: 'string' },
        'from-training': { type: 'boolean' },
        current: { type: 'string' },
        'source-ref': { type: 'string' },
        'based-on': { type: 'string' },
        global: { type: 'boolean' },
        effective: { type: 'boolean' },
        field: { type: 'string', multiple: true },
        clear: { type: 'string', multiple: true },
        mode: { type: 'string' },
        'buyer-name': { type: 'string' },
        'buyer-name-file': { type: 'string' },
        sale: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    throw new CliError(`${err.message}\n\n${USAGE}`, 2);
  }
}

function need(values, key) {
  const value = values[key];
  if (typeof value !== 'string' || value.trim() === '') throw new CliError(`missing --${key}\n\n${USAGE}`, 2);
  return value.trim();
}

function cloudUrl(values) {
  const url = values.cloud ?? process.env.META_LISTER_CLOUD_URL;
  if (!url) throw new CliError('give the cloud address with --cloud or META_LISTER_CLOUD_URL', 2);
  return url.replace(/\/+$/, '');
}

/** The --base-url of a testmarket TEST account: an http(s) address that is not on a real platform's site. */
function testmarketUrl(values) {
  const raw = need(values, 'base-url');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new CliError(`--base-url is not a web address: ${raw}`, 2);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new CliError(`--base-url must start with http:// or https://: ${raw}`, 2);
  const host = url.hostname.replace(/\.$/, '');
  if (REAL_PLATFORMS.test(host)) {
    throw new CliError(`refused: ${host} is a real platform. This tool only adds testmarket TEST accounts; the live Marketplace gates (O01, O02) have not passed.`, 2);
  }
  return raw;
}

function timeoutMs(values) {
  const seconds = Number(values['timeout-s'] ?? 120);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new CliError('--timeout-s must be a positive number of seconds', 2);
  return seconds * 1000;
}

async function api(base, method, path, { token, body } = {}) {
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  } catch (err) {
    throw new CliError(`cannot reach the cloud at ${base}: ${err.cause?.code ?? err.message}`);
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // not JSON
  }
  if (!res.ok) throw new CliError(`${method} ${path} failed: ${res.status} ${json?.error ?? text.slice(0, 200)}`);
  return json;
}

/** Reads a line from the terminal without showing it. The prompt goes to stderr so stdout stays capturable. */
async function askHidden(question) {
  const { stdin, stderr } = process;
  if (!stdin.isTTY) throw new CliError('set META_LISTER_ADMIN_PASSWORD (there is no terminal to ask in)', 2);
  stderr.write(question);
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.resume();
  return new Promise((resolve) => {
    let value = '';
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          stderr.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false);
          stderr.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

const pickAccount = (a) => ({
  account_id: a.account_id,
  display_name: a.display_name,
  platform: a.platform,
  platform_base_url: a.platform_base_url,
  external_handle: a.external_handle,
  status: a.status,
  status_reason: a.status_reason,
  device_id: a.device_id,
});

const TOKEN_FILE_MAX_BYTES = 8192;

/**
 * The GHL token from --token-file: the file's text without surrounding whitespace. Errors name the path only, never
 * any of the file's contents.
 */
function tokenFromFile(values) {
  const file = need(values, 'token-file');
  let text;
  try {
    if (statSync(file).size > TOKEN_FILE_MAX_BYTES) throw new CliError(`the token file ${file} is larger than ${TOKEN_FILE_MAX_BYTES} bytes`, 2);
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError(`cannot read the token file ${file}: ${err.code ?? 'read failed'}`, 2);
  }
  const token = text.trim();
  if (!token || /\s/.test(token)) throw new CliError(`the token file ${file} must hold exactly one token on one line`, 2);
  return token;
}

const GHL_MAP_OPTIONS = [
  ['pipeline', 'pipeline_id'],
  ['stage-new', 'stage_new_lead_id'],
  ['stage-engaged', 'stage_engaged_id'],
  ['stage-booked', 'stage_appointment_booked_id'],
  ['stage-done', 'stage_appointment_completed_id'],
  ['calendar', 'calendar_id'],
  ['lead-ref-field', 'lead_ref_custom_field_id'],
];

const FIELDS_PATH = '/v1/admin/assistant-fields';
const FIELDS_ACTIONS = ['show', 'set'];

const fieldsActions = {
  async show(values, call) {
    return call('GET', `${FIELDS_PATH}/${encodeURIComponent(need(values, 'dealership'))}`);
  },
  async set(values, call) {
    const dealership = need(values, 'dealership');
    const set = {};
    for (const pair of values.field ?? []) {
      const at = pair.indexOf('=');
      if (at <= 0) throw new CliError(`--field takes key=value, got "${pair.slice(0, 40)}"`, 2);
      const key = pair.slice(0, at).trim();
      if (Object.hasOwn(set, key)) throw new CliError(`--field ${key} is given twice`, 2);
      set[key] = pair.slice(at + 1);
    }
    const clear = values.clear ?? [];
    if (Object.keys(set).length === 0 && clear.length === 0) throw new CliError(`assistant-fields set needs --field key=value or --clear key\n\n${USAGE}`, 2);
    return call('PATCH', `${FIELDS_PATH}/${encodeURIComponent(dealership)}`, { set, clear });
  },
};

const CONFIG_FILE_MAX_BYTES = 2 * 1024 * 1024;
const CONFIG_PATH = '/v1/admin/assistant-config';
const CONFIG_ACTIONS = ['list', 'show', 'create-draft', 'diff', 'activate', 'rollback'];

/** --global or --dealership, never both and never neither, so a rollback never hits the global scope by accident. */
function configScope(values) {
  const hasDealership = values.dealership !== undefined;
  if (values.global && hasDealership) throw new CliError('give --global or --dealership, not both', 2);
  if (!values.global && !hasDealership) throw new CliError(`give --global or --dealership <dealership_id>\n\n${USAGE}`, 2);
  return values.global ? null : need(values, 'dealership');
}

/** The content of a new version from --file (JSON: instructions, settings, exampleSets, replays). Errors name the path only. */
function configContent(values) {
  const file = need(values, 'file');
  let text;
  try {
    if (statSync(file).size > CONFIG_FILE_MAX_BYTES) throw new CliError(`the file ${file} is larger than ${CONFIG_FILE_MAX_BYTES} bytes`, 2);
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError(`cannot read the file ${file}: ${err.code ?? 'read failed'}`, 2);
  }
  let content;
  try {
    content = JSON.parse(text);
  } catch {
    throw new CliError(`the file ${file} is not JSON`, 2);
  }
  if (!content || typeof content !== 'object' || Array.isArray(content)) throw new CliError(`the file ${file} must hold one JSON object`, 2);
  return content;
}

function configReview(values) {
  const review = { review_note: need(values, 'note') };
  if (values.approver !== undefined) review.approved_by = need(values, 'approver');
  return review;
}

const configSummary = (v) => ({
  version_id: v.version_id,
  scope: v.scope,
  dealership_id: v.dealership_id,
  version_number: v.version_number,
  state: v.state,
  source: v.source,
  approved_by: v.approved_by,
  content_sha256: v.content_sha256,
});

const configActions = {
  async list(values, call) {
    const dealershipId = configScope(values);
    const r = await call('GET', `${CONFIG_PATH}/versions${dealershipId ? `?dealership_id=${encodeURIComponent(dealershipId)}` : ''}`);
    return r.versions.map(configSummary);
  },
  async show(values, call) {
    if (values.effective) return call('GET', `${CONFIG_PATH}/dealerships/${encodeURIComponent(need(values, 'dealership'))}/effective`);
    return call('GET', `${CONFIG_PATH}/versions/${encodeURIComponent(need(values, 'id'))}`);
  },
  async 'create-draft'(values, call) {
    const body = { dealership_id: configScope(values), content: configContent(values) };
    if (values['based-on'] !== undefined) body.based_on_version_id = need(values, 'based-on');
    if (values['from-training']) {
      body.source = 'TRAINING_IMPORT';
      body.source_ref = need(values, 'source-ref');
    }
    return configSummary(await call('POST', `${CONFIG_PATH}/versions`, body));
  },
  async diff(values, call) {
    return call('GET', `${CONFIG_PATH}/versions/${encodeURIComponent(need(values, 'id'))}/diff?to=${encodeURIComponent(need(values, 'to'))}`);
  },
  async activate(values, call) {
    return configSummary(await call('POST', `${CONFIG_PATH}/versions/${encodeURIComponent(need(values, 'id'))}/activate`, configReview(values)));
  },
  async rollback(values, call) {
    const body = { dealership_id: configScope(values), expected_active_version_id: need(values, 'current'), ...configReview(values) };
    return configSummary(await call('POST', `${CONFIG_PATH}/rollback`, body));
  },
};

const PILOT_KINDS = ['CREATE_LISTING', 'UPDATE_LISTING', 'RETIRE_LISTING', 'SEND_REPLY'];
const REPLY_FILE_MAX_BYTES = 16_384;

function pilotKind(values) {
  const kind = need(values, 'kind');
  if (!PILOT_KINDS.includes(kind)) throw new CliError(`--kind must be one of ${PILOT_KINDS.join(', ')}`, 2);
  return kind;
}

/** A reply's text: from --text-file (kept out of the shell history) or --text, exactly as given apart from one final newline. */
function replyText(values) {
  if (values['text-file'] !== undefined) {
    const file = need(values, 'text-file');
    try {
      if (statSync(file).size > REPLY_FILE_MAX_BYTES) throw new CliError(`the text file ${file} is larger than ${REPLY_FILE_MAX_BYTES} bytes`, 2);
      return readFileSync(file, 'utf8').replace(/\r?\n$/, '');
    } catch (err) {
      if (err instanceof CliError) throw err;
      throw new CliError(`cannot read the text file ${file}: ${err.code ?? 'read failed'}`, 2);
    }
  }
  if (typeof values.text !== 'string' || values.text.trim() === '') throw new CliError(`missing --text-file or --text\n\n${USAGE}`, 2);
  return values.text;
}

/** The buyer's name for mark-sold: from --buyer-name-file (kept out of the shell history) or --buyer-name. Never printed. */
function buyerName(values) {
  if (values['buyer-name-file'] !== undefined) {
    const file = need(values, 'buyer-name-file');
    try {
      if (statSync(file).size > 1024) throw new CliError(`the buyer name file ${file} is larger than 1024 bytes`, 2);
      return readFileSync(file, 'utf8').trim();
    } catch (err) {
      if (err instanceof CliError) throw err;
      throw new CliError(`cannot read the buyer name file ${file}: ${err.code ?? 'read failed'}`, 2);
    }
  }
  if (typeof values['buyer-name'] !== 'string' || values['buyer-name'].trim() === '') {
    throw new CliError(`missing --buyer-name-file or --buyer-name\n\n${USAGE}`, 2);
  }
  return values['buyer-name'];
}

/** What pilot-preview and pilot-request ask about: the kind and its target, as the admin API takes them. */
function pilotTarget(values) {
  const kind = pilotKind(values);
  if (kind === 'CREATE_LISTING') return { kind, account_id: need(values, 'account'), vehicle_id: need(values, 'vehicle') };
  if (kind === 'SEND_REPLY') return { kind, lead_id: need(values, 'lead'), text: replyText(values) };
  return { kind, listing_id: need(values, 'listing') };
}

const linkPath = (values, suffix = '') => `/v1/admin/ghl/links/${encodeURIComponent(need(values, 'link'))}${suffix}`;

const pickJob = (j) => ({ job_id: j.job_id, kind: j.kind, state: j.state, attempt_no: j.attempt_no, failure_reason: j.failure_reason, result: j.result });

async function waitForJob(call, jobId, limitMs) {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const job = pickJob(await call('GET', `/v1/admin/jobs/${encodeURIComponent(jobId)}`));
    if (TERMINAL.has(job.state)) return job;
    if (Date.now() >= deadline) {
      const why = job.failure_reason ? ` (last reason: ${job.failure_reason}; run "accounts" to see the account status)` : '';
      throw new CliError(`job ${jobId} is still ${job.state} after ${Math.round(limitMs / 1000)} s${why}`, 3);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

const commands = {
  async login(values) {
    const base = cloudUrl(values);
    const email = need(values, 'email');
    const password = process.env.META_LISTER_ADMIN_PASSWORD || (await askHidden('Admin password: '));
    const session = await api(base, 'POST', '/v1/admin/login', { body: { email, password } });
    process.stderr.write(`signed in as ${email} (${session.role}); token valid until ${session.expires_at}\n`);
    return session.token;
  },
  async tenants(_values, call) {
    return call('GET', '/v1/admin/tenants');
  },
  async 'ghl-link-create'(values, call) {
    return call('POST', '/v1/admin/ghl/links', {
      dealership_id: need(values, 'dealership'),
      ghl_location_id: need(values, 'location'),
      environment: need(values, 'environment'),
    });
  },
  async 'ghl-link-map'(values, call) {
    const body = {};
    for (const [option, field] of GHL_MAP_OPTIONS) if (values[option] !== undefined) body[field] = need(values, option);
    if (values['opp-field']?.length) {
      body.opportunity_custom_field_ids = {};
      for (const pair of values['opp-field']) {
        const at = pair.indexOf('=');
        if (at <= 0 || at === pair.length - 1) throw new CliError(`--opp-field takes <name>=<id>, got: ${pair}`, 2);
        body.opportunity_custom_field_ids[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
      }
    }
    if (Object.keys(body).length === 0) throw new CliError(`ghl-link-map: give at least one mapping option\n\n${USAGE}`, 2);
    return call('PATCH', linkPath(values), body);
  },
  async 'ghl-link-token'(values, call) {
    const path = linkPath(values, '/credential');
    const token = tokenFromFile(values);
    // The cloud never echoes the token; only these fields are printed.
    const r = await call('PUT', path, { token });
    return { link_id: values.link.trim(), credential: 'set', state: r.state, rotated: r.rotated };
  },
  async 'ghl-link-verify'(values, call) {
    return call('POST', linkPath(values, '/verify'), {});
  },
  async 'ghl-link-status'(values, call) {
    if (values.link !== undefined) return call('GET', linkPath(values));
    return call('GET', `/v1/admin/ghl/dealerships/${encodeURIComponent(need(values, 'dealership'))}/status`);
  },
  async 'ghl-link-pause'(values, call) {
    return call('POST', linkPath(values, '/pause'), { reason: need(values, 'reason') });
  },
  async 'ghl-link-resume'(values, call) {
    return call('POST', linkPath(values, '/resume'), {});
  },
  async 'setup-dealership'(values, call) {
    const tenant = await call('POST', '/v1/admin/tenants', { name: need(values, 'tenant') });
    const body = { tenant_id: tenant.tenant_id, name: need(values, 'dealership') };
    if (values.timezone) body.timezone = values.timezone;
    const dealership = await call('POST', '/v1/admin/dealerships', body);
    return { tenant_id: tenant.tenant_id, dealership_id: dealership.dealership_id, name: dealership.name, timezone: dealership.timezone };
  },
  async dealerships(_values, call) {
    return call('GET', '/v1/admin/dealerships');
  },
  async 'add-dealership'(values, call) {
    const body = { tenant_id: need(values, 'tenant-id'), name: need(values, 'dealership') };
    if (values.timezone) body.timezone = values.timezone;
    return call('POST', '/v1/admin/dealerships', body);
  },
  async 'pairing-codes'(values, call) {
    const query = values.dealership ? `?dealership_id=${encodeURIComponent(values.dealership)}` : '';
    return call('GET', `/v1/admin/pairing-codes${query}`);
  },
  async 'revoke-pairing-code'(values, call) {
    return call('POST', `/v1/admin/pairing-codes/${encodeURIComponent(need(values, 'id'))}/revoke`);
  },
  async 'rename-device'(values, call) {
    return call('POST', `/v1/admin/devices/${encodeURIComponent(need(values, 'device'))}/rename`, { name: need(values, 'name') });
  },
  async 'pairing-code'(values, call) {
    return call('POST', '/v1/admin/pairing-codes', { dealership_id: need(values, 'dealership'), device_name: need(values, 'device-name') });
  },
  async devices(_values, call) {
    const rows = await call('GET', '/v1/admin/devices');
    return rows.map((d) => ({ device_id: d.device_id, name: d.name, status: d.status, agent_version: d.agent_version, last_seen_at: d.last_seen_at, stats: d.last_heartbeat?.stats ?? null }));
  },
  async 'revoke-device'(values, call) {
    const id = need(values, 'device');
    const r = await call('POST', `/v1/admin/devices/${encodeURIComponent(id)}/revoke`);
    return { device_id: id, revoked: r.revoked };
  },
  async 'add-account'(values, call) {
    const body = {
      device_id: need(values, 'device'),
      display_name: need(values, 'name'),
      platform: 'testmarket',
      platform_base_url: testmarketUrl(values),
      external_handle: need(values, 'handle'),
      auto_reply: !values['no-auto-reply'],
    };
    return pickAccount(await call('POST', '/v1/admin/accounts', body));
  },
  async accounts(_values, call) {
    return (await call('GET', '/v1/admin/accounts')).map(pickAccount);
  },
  async ready(values, call) {
    return pickAccount(await call('POST', `/v1/admin/accounts/${encodeURIComponent(need(values, 'account'))}/ready`));
  },
  async 'rename-account'(values, call) {
    const body = {};
    if (values.name !== undefined) body.display_name = need(values, 'name');
    if (values.handle !== undefined) body.external_handle = need(values, 'handle');
    if (Object.keys(body).length === 0) throw new CliError(`rename-account needs --name or --handle

${USAGE}`, 2);
    return pickAccount(await call('POST', `/v1/admin/accounts/${encodeURIComponent(need(values, 'account'))}/rename`, body));
  },
  async 'disable-account'(values, call) {
    return pickAccount(await call('POST', `/v1/admin/accounts/${encodeURIComponent(need(values, 'account'))}/disable`));
  },
  async 'enable-account'(values, call) {
    return pickAccount(await call('POST', `/v1/admin/accounts/${encodeURIComponent(need(values, 'account'))}/enable`));
  },
  async 'move-account'(values, call) {
    const id = need(values, 'account');
    return pickAccount(await call('POST', `/v1/admin/accounts/${encodeURIComponent(id)}/move`, { device_id: need(values, 'device') }));
  },
  async 'reply-mode'(values, call) {
    const mode = need(values, 'mode').toUpperCase();
    if (!['OFF', 'REVIEW', 'AUTO'].includes(mode)) throw new CliError('--mode must be OFF, REVIEW or AUTO', 2);
    return call('POST', `/v1/admin/accounts/${encodeURIComponent(need(values, 'account'))}/reply-mode`, { mode });
  },
  async 'sync-inbox'(values, call) {
    const limit = values.wait ? timeoutMs(values) : 0;
    const r = await call('POST', `/v1/admin/accounts/${encodeURIComponent(need(values, 'account'))}/sync-inbox`);
    if (values.wait) return waitForJob(call, r.job.job_id, limit);
    return { job_id: r.job.job_id, kind: r.job.kind, state: r.job.state, created: r.created };
  },
  async job(values, call) {
    const id = need(values, 'id');
    if (values.wait) return waitForJob(call, id, timeoutMs(values));
    return pickJob(await call('GET', `/v1/admin/jobs/${encodeURIComponent(id)}`));
  },
  async 'mark-sold'(values, call) {
    const body = { buyer_name: buyerName(values) };
    if (values.lead !== undefined) body.buyer_lead_id = need(values, 'lead');
    if (values.account !== undefined) body.account_id = need(values, 'account');
    const r = await call('POST', `/v1/admin/vehicles/${encodeURIComponent(need(values, 'vehicle'))}/mark-sold`, body);
    // Only ids and counts: the buyer's name stays off the screen and out of any captured output.
    return {
      sale_id: r.sale.sale_id,
      vehicle_id: r.sale.vehicle_id,
      listing_id: r.sale.listing_id ?? null,
      account_id: r.sale.account_id ?? null,
      buyer_lead_id: r.sale.buyer_lead_id ?? null,
      sold_at: r.sale.sold_at,
      created: r.created,
      follow_ups: r.follow_ups,
      retire: r.retire,
    };
  },
  async 'undo-sold'(values, call) {
    return call('POST', `/v1/admin/sales/${encodeURIComponent(need(values, 'sale'))}/undo`, {});
  },
  async sales(values, call) {
    const query = values.dealership !== undefined ? `?dealership_id=${encodeURIComponent(need(values, 'dealership'))}` : '';
    return call('GET', `/v1/admin/sales${query}`);
  },
  async 'send-follow-ups'(values, call) {
    return call('POST', `/v1/admin/sales/${encodeURIComponent(need(values, 'sale'))}/send-follow-ups`, {});
  },
  async diagnose(values, call) {
    return call('GET', `/v1/admin/diagnostics/dealerships/${encodeURIComponent(need(values, 'dealership'))}`);
  },
  async 'pilot-preview'(values, call) {
    const p = await call('POST', '/v1/admin/pilot/preview', pilotTarget(values));
    return { kind: p.kind, account_id: p.account_id, operation_key: p.operation_key, payload_sha256: p.payload_sha256, canonical_payload: p.canonical_payload };
  },
  async 'pilot-approve'(values, call) {
    const body = { account_id: need(values, 'account'), kind: pilotKind(values), payload_sha256: need(values, 'sha256') };
    if (values.minutes !== undefined) {
      const minutes = Number(values.minutes);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) throw new CliError('--minutes must be a whole number from 1 to 60', 2);
      body.minutes = minutes;
    }
    return call('POST', '/v1/admin/pilot/approvals', body);
  },
  async 'pilot-request'(values, call) {
    const target = pilotTarget(values);
    const r =
      target.kind === 'CREATE_LISTING'
        ? await call('POST', '/v1/admin/listings', { account_id: target.account_id, vehicle_id: target.vehicle_id })
        : target.kind === 'SEND_REPLY'
          ? await call('POST', `/v1/admin/leads/${encodeURIComponent(target.lead_id)}/reply`, { text: target.text })
          : await call('POST', `/v1/admin/listings/${encodeURIComponent(target.listing_id)}/${target.kind === 'UPDATE_LISTING' ? 'update' : 'retire'}`);
    return { job_id: r.job.job_id, kind: r.job.kind, state: r.job.state, payload_sha256: r.job.payload_hash, created: r.created };
  },
  async 'pilot-assign'(values, call) {
    const body = { account_id: need(values, 'account'), vehicle_id: need(values, 'vehicle') };
    if (values.note !== undefined) body.note = values.note;
    if (values['allow-duplicate']) body.allow_duplicate = true;
    return call('POST', '/v1/admin/pilot/assignments', body);
  },
  async 'pilot-unassign'(values, call) {
    return call('POST', `/v1/admin/pilot/assignments/${encodeURIComponent(need(values, 'id'))}/end`, values.note === undefined ? {} : { note: values.note });
  },
  async 'pilot-policy'(values, call, positionals) {
    const action = positionals[1];
    const path = `/v1/admin/pilot/policies/${encodeURIComponent(need(values, 'account'))}`;
    if (action === 'show') return call('GET', path);
    if (action === 'unattended-on') return call('POST', `${path}/unattended-on`, { acceptance_ref: need(values, 'acceptance-ref') });
    if (action === 'unattended-off') return call('POST', `${path}/unattended-off`, { reason: need(values, 'reason') });
    if (action !== 'set') throw new CliError(`pilot-policy takes show, set, unattended-on or unattended-off

${USAGE}`, 2);
    const body = {};
    if (values.kinds !== undefined) body.allowed_kinds = values.kinds.trim() === 'none' ? [] : values.kinds.split(',').map((k) => k.trim());
    if (values.ramp !== undefined) {
      try {
        body.daily_ramp = JSON.parse(values.ramp);
      } catch {
        throw new CliError('--ramp must be a JSON list such as [{"CREATE_LISTING":1},{"CREATE_LISTING":2}]', 2);
      }
    }
    if (values['replies-per-hour'] !== undefined) {
      const n = Number(values['replies-per-hour']);
      if (!Number.isInteger(n) || n < 0) throw new CliError('--replies-per-hour must be a whole number, 0 or more', 2);
      body.replies_per_hour = n;
    }
    if (values['active-hours'] !== undefined) body.active_hours = need(values, 'active-hours');
    if (Object.keys(body).length === 0) throw new CliError(`pilot-policy set: give at least one of --kinds, --ramp, --replies-per-hour, --active-hours

${USAGE}`, 2);
    return call('PATCH', path, body);
  },
  async reconcile(values, call) {
    const r = await call('POST', `/v1/admin/jobs/${encodeURIComponent(need(values, 'id'))}/reconcile`);
    return { verify_job_id: r.job.job_id, kind: r.job.kind, state: r.job.state, created: r.created };
  },
  async 'assistant-config'(values, call, positionals) {
    const action = positionals[1];
    if (!CONFIG_ACTIONS.includes(action)) throw new CliError(`assistant-config needs one of: ${CONFIG_ACTIONS.join(', ')}\n\n${USAGE}`, 2);
    return configActions[action](values, call);
  },
  async 'assistant-fields'(values, call, positionals) {
    const action = positionals[1];
    if (!FIELDS_ACTIONS.includes(action)) throw new CliError(`assistant-fields needs one of: ${FIELDS_ACTIONS.join(', ')}\n\n${USAGE}`, 2);
    return fieldsActions[action](values, call);
  },
};

async function main(argv) {
  const { positionals, values } = parse(argv);
  const command = positionals[0];
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!command) throw new CliError(USAGE, 2);
  if (!Object.hasOwn(commands, command)) throw new CliError(`unknown command "${command}"\n\n${USAGE}`, 2);
  let call;
  if (command !== 'login') {
    const token = process.env.META_LISTER_ADMIN_TOKEN;
    if (!token) throw new CliError('set META_LISTER_ADMIN_TOKEN first (it comes from "login")', 2);
    const base = cloudUrl(values);
    call = (method, path, body) => api(base, method, path, { token, body });
  }
  const out = await commands[command](values, call, positionals);
  process.stdout.write(typeof out === 'string' ? `${out}\n` : `${JSON.stringify(out, null, 2)}\n`);
  if (values.wait && out && out.state !== 'VERIFIED') {
    process.stderr.write(`job ended ${out.state}${out.failure_reason ? ` (${out.failure_reason})` : ''}\n`);
    return 4;
  }
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`${err instanceof CliError ? err.message : `unexpected error: ${err?.stack ?? err}`}\n`);
    process.exitCode = err instanceof CliError ? err.exitCode : 1;
  },
);
