import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { rootCertificates } from 'node:tls';
import {
  AgentChallengeResponseSchema,
  AgentPollResponseSchema,
  AgentTokenResponseSchema,
  agentChallengeText,
  INVENTORY_ROUTES,
  POLL_WAIT_MS,
  type FetchRequest,
  type FetchResultBody,
} from '../shared/inventory-protocol.js';
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '../shared/protocol.js';

/*
 * The agent's side of the cloud contract (src/shared/inventory-protocol.ts). Outbound only, like the worker.
 *
 * The pilot cloud's certificate comes from a private CA. The worker trusts it by adding that CA to the public roots
 * (NODE_EXTRA_CA_CERTS in its unit); the agent does the same with the file named in its own settings, so the public
 * roots stay trusted and nothing is ever accepted unverified.
 */

/** The cloud answered, and the answer was "no". A network failure is any other error: there we do not know. */
export class CloudRefused extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`cloud refused: ${status} ${code}`);
  }
}

/** The challenge or the token was refused: until the worker registers this agent's public key that is the normal answer. */
export class AuthRefused extends CloudRefused {}

export interface AgentCloudOptions {
  cloudUrl: string;
  deviceId: string;
  /** Signs the challenge text; the private key never enters this module. */
  sign: (text: string) => string;
  /** PEM of a private CA, trusted beside the public roots. */
  extraCaPem?: string;
  /** Time allowed for an ordinary call. The poll gets POLL_WAIT_MS on top. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
/** A result carries up to 12 MiB of body as base64: give the upload room on a slow dealership line. */
const RESULT_TIMEOUT_MS = 120_000;
const MAX_ANSWER_BYTES = 1024 * 1024;
/** Sign in again when the token has less than this left, so a long poll never starts on a token about to lapse. */
const TOKEN_MARGIN_MS = 60_000;

interface Answer {
  status: number;
  text: string;
}

export class AgentCloudClient {
  private token: string | null = null;
  private tokenExpiresAtMs = 0;
  private readonly ca: string[] | undefined;
  private readonly timeoutMs: number;

  constructor(private readonly opts: AgentCloudOptions) {
    this.ca = opts.extraCaPem ? [...rootCertificates, opts.extraCaPem] : undefined;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private send(method: string, path: string, body: unknown, token: string | null, timeoutMs: number, signal?: AbortSignal): Promise<Answer> {
    const url = new URL(path, this.opts.cloudUrl);
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
    const headers: Record<string, string | number> = { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = payload.length;
    }
    if (token) headers['authorization'] = `Bearer ${token}`;
    return new Promise<Answer>((resolve, reject) => {
      const secure = url.protocol === 'https:';
      const req = (secure ? httpsRequest : httpRequest)(url, { method, headers, ...(secure && this.ca ? { ca: this.ca } : {}), ...(signal ? { signal } : {}) }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_ANSWER_BYTES) req.destroy(new Error('the cloud answer is larger than expected'));
          else chunks.push(chunk);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error(`no answer from the cloud within ${timeoutMs} ms`)));
      req.on('error', reject);
      req.end(payload);
    });
  }

  private static errorCode(answer: Answer): string {
    try {
      const code = (JSON.parse(answer.text) as { error?: unknown }).error;
      if (typeof code === 'string' && code) return code.slice(0, 100);
    } catch {
      // not JSON
    }
    return 'HTTP_ERROR';
  }

  private static json(answer: Answer): unknown {
    try {
      return JSON.parse(answer.text);
    } catch {
      throw new Error(`the cloud answered ${answer.status} with something that is not JSON`);
    }
  }

  private async signIn(signal?: AbortSignal): Promise<string> {
    const { deviceId } = this.opts;
    const challenge = await this.send('POST', INVENTORY_ROUTES.challenge, { device_id: deviceId }, null, this.timeoutMs, signal);
    if (challenge.status < 200 || challenge.status >= 300) throw new AuthRefused(challenge.status, AgentCloudClient.errorCode(challenge));
    const { nonce } = AgentChallengeResponseSchema.parse(AgentCloudClient.json(challenge));
    const signature = this.opts.sign(agentChallengeText(deviceId, nonce));
    const token = await this.send('POST', INVENTORY_ROUTES.token, { device_id: deviceId, nonce, signature }, null, this.timeoutMs, signal);
    if (token.status < 200 || token.status >= 300) throw new AuthRefused(token.status, AgentCloudClient.errorCode(token));
    const issued = AgentTokenResponseSchema.parse(AgentCloudClient.json(token));
    // An unreadable expiry means "unknown": the token is then used until the cloud answers 401.
    this.tokenExpiresAtMs = Date.parse(issued.expires_at) || Number.POSITIVE_INFINITY;
    return issued.token;
  }

  /** One authenticated call: signs in first when needed, and once more after a 401. */
  private async call(method: string, path: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<Answer> {
    if (!this.token || this.tokenExpiresAtMs - Date.now() < TOKEN_MARGIN_MS) {
      this.token = null;
      this.token = await this.signIn(signal);
    }
    let answer = await this.send(method, path, body, this.token, timeoutMs, signal);
    if (answer.status === 401) {
      this.token = null;
      this.token = await this.signIn(signal);
      answer = await this.send(method, path, body, this.token, timeoutMs, signal);
      if (answer.status === 401) this.token = null;
    }
    return answer;
  }

  /** Reports health and waits for one fetch request. null: the cloud had none (204), poll again at once. */
  async poll(body: { instance_id: string; version: string; capabilities: string[]; stats?: Record<string, unknown> }, signal?: AbortSignal): Promise<FetchRequest | null> {
    const answer = await this.call('POST', INVENTORY_ROUTES.poll, body, POLL_WAIT_MS + this.timeoutMs, signal);
    if (answer.status === 204) return null;
    if (answer.status < 200 || answer.status >= 300) throw new CloudRefused(answer.status, AgentCloudClient.errorCode(answer));
    return AgentPollResponseSchema.parse(AgentCloudClient.json(answer)).request;
  }

  /** Hands one outcome back. 'dropped': the cloud no longer knows the request (404), so there is nobody to tell. */
  async postResult(id: string, result: FetchResultBody, signal?: AbortSignal): Promise<'accepted' | 'dropped'> {
    const answer = await this.call('POST', INVENTORY_ROUTES.result.replace(':id', encodeURIComponent(id)), result, RESULT_TIMEOUT_MS, signal);
    if (answer.status === 404) return 'dropped';
    if (answer.status < 200 || answer.status >= 300) throw new CloudRefused(answer.status, AgentCloudClient.errorCode(answer));
    return 'accepted';
  }
}
