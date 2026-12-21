/**
 * Small HTTP clients for the pilot scripts: the cloud's admin API and testmarket's control API (the simulated outside
 * world and test oracle; worker code never calls it). They never print or log a token or password. HTTPS trust comes
 * from NODE_EXTRA_CA_CERTS, which must be set before node starts (scripts/pilot-env.ps1 sets it).
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly path: string,
  ) {
    super(`${path} answered ${status} ${code}`);
  }
}

async function requestJson(base: string, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; json: Json }> {
  const res = await fetch(new URL(path, base), {
    method,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await res.text();
  try {
    return { status: res.status, json: text ? JSON.parse(text) : null };
  } catch {
    return { status: res.status, json: { error: 'NOT_JSON' } };
  }
}

export class AdminClient {
  private constructor(
    readonly baseUrl: string,
    private readonly token: string,
    readonly role: string,
    readonly tenantId: string | null,
  ) {}

  /** Signs in to the admin API. Returns null for a wrong email or password. */
  static async login(baseUrl: string, email: string, password: string): Promise<AdminClient | null> {
    const { status, json } = await requestJson(baseUrl, 'POST', '/v1/admin/login', {}, { email, password });
    if (status === 401) return null;
    if (status !== 200) throw new ApiError(status, json?.error ?? 'HTTP_ERROR', '/v1/admin/login');
    return new AdminClient(new URL(baseUrl).origin, json.token, json.role, json.tenant_id ?? null);
  }

  async call(method: string, path: string, body?: unknown): Promise<Json> {
    const { status, json } = await requestJson(this.baseUrl, method, path, { authorization: `Bearer ${this.token}` }, body);
    if (status < 200 || status > 299) throw new ApiError(status, json?.error ?? 'HTTP_ERROR', path);
    return json;
  }
}

export class TestmarketControl {
  readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly controlToken: string,
  ) {
    this.baseUrl = new URL(baseUrl).origin;
  }

  call(method: string, path: string, body?: unknown): Promise<{ status: number; json: Json }> {
    return requestJson(this.baseUrl, method, path, { 'x-control-token': this.controlToken }, body);
  }

  /** Creates a testmarket TEST user. A user with that name already there counts as done. */
  async ensureUser(username: string, password: string, displayName: string): Promise<'created' | 'exists'> {
    const { status, json } = await this.call('POST', '/__control/users', { username, password, displayName });
    if (status === 201) return 'created';
    if (status === 409 && json?.error === 'USER_EXISTS') return 'exists';
    throw new ApiError(status, json?.error ?? 'HTTP_ERROR', '/__control/users');
  }

  /** A simulated buyer writes to the seller about a testmarket listing. */
  async buyerMessage(input: { listingId: string; buyerName: string; body: string; threadId?: string }): Promise<{ threadId: string; messageId: string }> {
    const { status, json } = await this.call('POST', '/__control/buyer-message', input);
    if (status !== 201) throw new ApiError(status, json?.error ?? 'HTTP_ERROR', '/__control/buyer-message');
    return json;
  }

  /** testmarket's ground truth (users without password hashes, listings, threads, messages). */
  async state(): Promise<Json> {
    const { status, json } = await this.call('GET', '/__control/state');
    if (status !== 200) throw new ApiError(status, json?.error ?? 'HTTP_ERROR', '/__control/state');
    return json;
  }
}

/** Plain-words reason for a network failure, or null when the error is something else. */
export function explainFetchError(err: unknown): string | null {
  if ((err as Error | undefined)?.name === 'TimeoutError') return 'The request took longer than 2 minutes. Check that the cloud is running and reachable.';
  if (!(err instanceof TypeError)) return null;
  const cause = (err as TypeError & { cause?: { code?: string; message?: string } }).cause;
  const code = cause?.code ?? '';
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return 'The cloud certificate is for a different address. Re-issue it with scripts/pilot-ca.sh for the address in pilot.json, then restart the cloud.';
  if (/CERT|SELF_SIGNED|UNABLE_TO_(VERIFY|GET)/.test(code)) return `The pilot certificate is not trusted here (${code}). Start node with NODE_EXTRA_CA_CERTS set to the pilot ca.crt (scripts/pilot-env.ps1 sets it).`;
  if (code === 'ECONNREFUSED') return 'Nothing is listening at that address. Start the cloud and testmarket first (scripts/pilot-run.ps1).';
  if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT') return 'The connection timed out. Check the address in pilot.json and the Windows firewall rules.';
  return `Network error: ${code || cause?.message || err.message}`;
}
