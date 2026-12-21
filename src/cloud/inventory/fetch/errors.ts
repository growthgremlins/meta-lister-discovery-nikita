/** Every way a safe fetch can fail. The crawler branches on `code`; `detail` is for people reading a run report. */
export type FetchErrorCode =
  | 'SSRF_BLOCKED'
  | 'ROBOTS_DISALLOWED'
  | 'BLOCKED_BY_SITE'
  | 'ACCESS_DENIED'
  | 'TIMEOUT'
  | 'TOO_LARGE'
  | 'BAD_CONTENT_TYPE'
  | 'TOO_MANY_REDIRECTS'
  | 'HTTP_ERROR'
  | 'NETWORK_ERROR'
  | 'PAGE_BUDGET_EXCEEDED'
  | 'HOST_NOT_ALLOWED'
  /** The dealership box that collects this source is not answering (offline, short of memory, or not wired here). */
  | 'BOX_UNAVAILABLE'
  /** The box took a request and returned nothing in time. */
  | 'BOX_TIMEOUT'
  /** This cloud has no contact page configured, so it reads no site itself; only box-collected sources work. */
  | 'CLOUD_FETCH_NOT_CONFIGURED';

export interface RedirectHop {
  url: string;
  status: number;
  location: string;
}

/** What a fetch proves about the response it returned: enough to show later where a listing's data came from. */
export interface FetchEvidence {
  requestedUrl: string;
  finalUrl: string;
  redirectChain: RedirectHop[];
  status: number;
  /** A fixed selection of response headers. Cookies are never kept. */
  headers: Record<string, string>;
  fetchedAt: string;
  /** Length of the decoded body. */
  byteLength: number;
  /** Hex sha256 of the decoded body. */
  sha256: string;
  /** The address the fetcher checked and then connected to; "box:<device id>" when the dealership box made the request. */
  remoteAddress: string;
}

export interface FetchErrorInit {
  status?: number;
  cause?: unknown;
  evidence?: Partial<FetchEvidence>;
}

export class FetchError extends Error {
  override readonly name = 'FetchError';
  readonly status?: number;
  readonly evidence?: Partial<FetchEvidence>;

  constructor(
    readonly code: FetchErrorCode,
    readonly url: string,
    readonly detail: string,
    init: FetchErrorInit = {},
  ) {
    super(`${code}${init.status === undefined ? '' : `(${init.status})`}: ${detail} [${url}]`, { cause: init.cause });
    if (init.status !== undefined) this.status = init.status;
    if (init.evidence !== undefined) this.evidence = init.evidence;
  }
}
