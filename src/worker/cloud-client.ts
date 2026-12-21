import { ASSIST_ROUTE, AssistResponseSchema, type AssistAction, type AssistRequest } from '../shared/operator-assist.js';
import { generateEd25519, signB64 } from '../shared/crypto.js';
import {
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  type CompletionReport,
  type EnrollmentRequest,
  type Heartbeat,
  type InboxReport,
  type JobEnvelope,
  type JobEvents,
  type Lease,
} from '../shared/protocol.js';
import { INBOX_HINT_PATH, InboxHintAnswerSchema, type InboxHintAnswer } from '../shared/protocol.js';
import { INVENTORY_ROUTES } from '../shared/inventory-protocol.js';
import { deviceAuthText } from '../shared/signing.js';
import type { DeviceIdentity } from './identity.js';

/** The cloud answered, and the answer was "no". Distinct from a network failure, where we do not know the answer. */
export class CloudError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`cloud refused: ${status} ${code}`);
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;

async function send(baseUrl: string, method: string, path: string, body: unknown, token: string | null, timeoutMs: number): Promise<Response> {
  const headers: Record<string, string> = { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers['authorization'] = `Bearer ${token}`;
  return fetch(new URL(path, baseUrl), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function failure(res: Response): Promise<CloudError> {
  let code = 'HTTP_ERROR';
  try {
    code = ((await res.json()) as { error?: string }).error ?? code;
  } catch {
    // not JSON
  }
  return new CloudError(res.status, code);
}

/** Outbound-only HTTPS client for the device API. The dealership never opens a port for us (blueprint N01). */
export class CloudClient {
  private token: string | null = null;
  private tokenExpiresAtMs = 0;

  constructor(
    private readonly identity: DeviceIdentity,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {}

  /** First boot: generate this box's key pair locally and redeem the one-time pairing code. */
  static async pair(cloudUrl: string, code: string, opts: { deviceName?: string; agentVersion: string }): Promise<DeviceIdentity> {
    const keys = generateEd25519();
    const res = await send(cloudUrl, 'POST', '/v1/device/pair', { code, public_key_pem: keys.publicKeyPem, device_name: opts.deviceName, agent_version: opts.agentVersion }, null, DEFAULT_TIMEOUT_MS);
    if (!res.ok) throw await failure(res);
    const paired = (await res.json()) as {
      device_id: string;
      tenant_id: string;
      dealership_id: string;
      cloud_signing_public_key_pem: string;
      protocol_version: number;
    };
    return {
      ...paired,
      cloud_url: cloudUrl,
      private_key_pem: keys.privateKeyPem,
      public_key_pem: keys.publicKeyPem,
      paired_at: new Date().toISOString(),
    };
  }

  private async signIn(): Promise<string> {
    const challenge = await send(this.identity.cloud_url, 'POST', '/v1/device/auth/challenge', { device_id: this.identity.device_id }, null, this.timeoutMs);
    if (!challenge.ok) throw await failure(challenge);
    const { nonce } = (await challenge.json()) as { nonce: string };
    const signature = signB64(this.identity.private_key_pem, deviceAuthText(this.identity.device_id, nonce));
    const token = await send(this.identity.cloud_url, 'POST', '/v1/device/auth/token', { device_id: this.identity.device_id, nonce, signature }, null, this.timeoutMs);
    if (!token.ok) throw await failure(token);
    const issued = (await token.json()) as { token: string; expires_at: string };
    this.tokenExpiresAtMs = Date.parse(issued.expires_at) || 0;
    return issued.token;
  }

  private async call(method: string, path: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<Response> {
    this.token ??= await this.signIn();
    let res = await send(this.identity.cloud_url, method, path, body, this.token, timeoutMs);
    if (res.status === 401) {
      this.token = await this.signIn();
      res = await send(this.identity.cloud_url, method, path, body, this.token, timeoutMs);
    }
    if (!res.ok) throw await failure(res);
    return res;
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await (await this.call(method, path, body)).json()) as T;
  }

  /**
   * A device token valid for at least another minute, for the sign-in stream: a WebSocket handshake cannot retry a 401
   * by itself the way call() does. refresh = true signs in again regardless.
   */
  async bearerToken(refresh = false): Promise<string> {
    if (refresh || !this.token || this.tokenExpiresAtMs - Date.now() < 60_000) this.token = await this.signIn();
    return this.token;
  }

  heartbeat(body: Heartbeat) {
    return this.json<{
      server_time: string;
      accounts: { account_id: string; platform: string; status: string }[];
      enrollments?: EnrollmentRequest[];
      /**
       * The https origins of this device's dealership website(s) the Store-UI operator may open. A cloud that knows the
       * field always sends it (possibly empty: no dealer page may be opened); an older cloud leaves it out.
       */
      dealer_origins?: string[];
    }>('POST', '/v1/device/heartbeat', body);
  }

  /**
   * Registers the inventory agent's Ed25519 public key for this device (src/worker/inventory_agent_key.ts), with the
   * worker's own device token. Idempotent on the cloud; a 404 means a cloud from before the agent.
   */
  async registerInventoryAgentKey(publicKeyPem: string): Promise<void> {
    await this.call('POST', INVENTORY_ROUTES.agentKey, { public_key_pem: publicKeyPem });
  }

  claim(availableAccountIds: string[]) {
    return this.json<{ job: JobEnvelope | null }>('POST', '/v1/device/jobs/claim', { available_account_ids: availableAccountIds });
  }

  beginSend(jobId: string, attemptNo: number) {
    return this.json<{ lease: Lease }>('POST', `/v1/device/jobs/${jobId}/begin-send`, { attempt_no: attemptNo });
  }

  events(jobId: string, body: JobEvents) {
    return this.json<{ accepted: number }>('POST', `/v1/device/jobs/${jobId}/events`, body);
  }

  complete(jobId: string, report: CompletionReport) {
    return this.json<{ state: string }>('POST', `/v1/device/jobs/${jobId}/complete`, report);
  }

  inbox(report: InboxReport) {
    return this.json<{ new_messages: number; new_leads: number; reply_jobs: string[] }>('POST', '/v1/device/inbox', report);
  }

  /** D69: the open page of this account shows a new message; the cloud decides whether an inbox read follows. */
  async inboxHint(accountId: string): Promise<InboxHintAnswer> {
    return InboxHintAnswerSchema.parse(await (await this.call('POST', INBOX_HINT_PATH, { account_id: accountId })).json());
  }

  /** D60: one question to the operator's AI fallback. Throws CloudError when the cloud has it off or refuses. */
  async operatorAssist(request: AssistRequest): Promise<AssistAction> {
    // The cloud waits up to 45 s for the model; this call waits a little longer than that.
    return AssistResponseSchema.parse(await (await this.call('POST', ASSIST_ROUTE, request, 60_000)).json()).action;
  }

  async photo(photoId: string): Promise<Buffer> {
    return Buffer.from(await (await this.call('GET', `/v1/device/photos/${photoId}`)).arrayBuffer());
  }
}
