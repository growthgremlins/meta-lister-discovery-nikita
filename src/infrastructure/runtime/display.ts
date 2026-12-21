/** Display provider contracts for the headed browser runtime (Cycle 2 spec section 5). Details are secret-free. */
export interface DisplayGeometry {
  width: number;
  height: number;
  depth: 24;
}

export type DisplayErrorCode =
  | 'XVFB_BINARY_MISSING'
  | 'DISPLAY_START_TIMEOUT'
  | 'DISPLAY_IN_USE'
  | 'STALE_SOCKET'
  | 'AUTH_FILE_INSECURE'
  | 'AUTH_REJECTED'
  | 'HANDSHAKE_FAILED'
  | 'GEOMETRY_MISMATCH'
  | 'NOT_LINUX'
  | 'DISPLAY_LOST';

export class DisplayError extends Error {
  constructor(
    readonly code: DisplayErrorCode,
    message?: string,
    readonly detail: Record<string, string | number> = {},
  ) {
    super(message ? `${code}: ${message}` : code);
    this.name = 'DisplayError';
  }
}

export interface DisplayReadiness {
  ok: true;
  display: string;
  geometry: DisplayGeometry;
  vendor: string;
  handshakeMs: number;
}

export type DisplayLossReason = { code: 'DISPLAY_LOST'; exitCode: number | null; signal: string | null };

export interface DisplayLease {
  readonly accountId: string;
  readonly display: string; // ":<n>"
  readonly xauthorityPath: string; // a path; the cookie never leaves the provider
  readonly geometry: DisplayGeometry;
  readonly serverPid: number;
  readonly startedAt: string; // ISO-8601
  readonly lost: Promise<DisplayLossReason>;
  env(): { DISPLAY: string; XAUTHORITY: string };
  verify(): Promise<DisplayReadiness>; // live handshake; throws DisplayError
  isAlive(): boolean; // sync: child has not exited and process.kill(serverPid, 0) succeeds
  lastVerify(): { ok: true; at: string } | { ok: false; code: DisplayErrorCode; at: string; detail?: Record<string, string | number> } | null; // sync
  release(): Promise<void>; // idempotent; signals only serverPid
}

export interface OrphanReport {
  killed: number[];
  leftAlone: { pid: number; reason: 'ORPHAN_NOT_OURS' | 'NOT_RUNNING' | 'AUTH_FILE_INSECURE' }[];
}

export interface DisplayProvider {
  acquire(accountId: string, signal?: AbortSignal): Promise<DisplayLease>; // one live lease per account, else DISPLAY_IN_USE
  reconcileOrphans(): Promise<OrphanReport>;
  active(): readonly { accountId: string; display: string; serverPid: number }[];
}
