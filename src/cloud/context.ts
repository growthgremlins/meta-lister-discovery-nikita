import type { KeyPairPem } from '../shared/crypto.js';
import type { Db } from './db/db.js';
import type { GhlRuntime } from './ghl/runtime.js';

export interface CloudConfig {
  /** Ed25519 key the cloud signs execution leases with. Devices pin its public half at pairing. */
  signingKey: KeyPairPem;
  /** How long a claimed (not yet sending) job stays leased without progress. */
  claimLeaseSeconds: number;
  /** How long a job may stay in SENDING without progress before it becomes UNKNOWN. */
  sendLeaseSeconds: number;
  deviceTokenTtlSeconds: number;
  staffTokenTtlSeconds: number;
  pairingCodeTtlSeconds: number;
  /** Retries for attempts that provably sent nothing. Unknown outcomes are never retried. */
  maxNotSentRetries: number;
  /**
   * Facebook sign-in and session check (task sgn-1): true only when META_LISTER_FACEBOOK_SIGN_IN=enabled in the cloud's
   * env. Off by default; off means exactly the old behaviour. It never opens listing, inbox or replies (O01/O02).
   */
  facebookSignIn: boolean;
  /** META_LISTER_PILOT_UNATTENDED=enabled (task pil-4a). false (the default): no unattended pilot work at all. */
  pilotUnattended: boolean;
  /**
   * META_LISTER_PILOT_AUTO_ASSIGN=enabled (task pil-4f): the listing planner assigns a vehicle nobody assigned to one
   * eligible UNATTENDED pilot account. It acts only with pilotUnattended. false (the default): only staff assign.
   */
  pilotAutoAssign: boolean;
  /**
   * Staff sign-in limits (task dsh-1a, D45). staffLoginMaxFailures failed sign-ins for one email inside
   * staffLoginWindowSeconds lock that email for staffLockoutSeconds (unknown emails exactly like known ones). Each client
   * address has a token bucket of staffLoginAddressBurst attempts that refills one attempt every
   * staffLoginAddressRefillSeconds. Settings META_LISTER_STAFF_LOGIN_MAX_FAILURES and META_LISTER_STAFF_LOCKOUT_MINUTES
   * (window and lock alike); defaults 5 failures, 15 minutes, 20 attempts, one more every 30 seconds.
   */
  staffLoginMaxFailures: number;
  staffLoginWindowSeconds: number;
  staffLockoutSeconds: number;
  staffLoginAddressBurst: number;
  staffLoginAddressRefillSeconds: number;
  /**
   * META_LISTER_TRUST_PROXY=1: the cloud sits behind a reverse proxy on this machine (Caddy), so the sign-in limits take
   * the client address from the last X-Forwarded-For entry. false (the default): the socket's own address, always.
   */
  trustProxy: boolean;
  /**
   * META_LISTER_STAFF_2FA (task dsh-1b): 'optional' (the default) lets each staff member switch on the authenticator-app
   * code; 'required' holds every user without it at the enrolment page before any other page or the admin API.
   */
  staffTwoFactor: 'optional' | 'required';
}

export function defaultConfig(signingKey: KeyPairPem, overrides: Partial<CloudConfig> = {}): CloudConfig {
  return {
    signingKey,
    claimLeaseSeconds: 60,
    sendLeaseSeconds: 300,
    deviceTokenTtlSeconds: 3600,
    staffTokenTtlSeconds: 12 * 3600,
    pairingCodeTtlSeconds: 900,
    maxNotSentRetries: 3,
    facebookSignIn: false,
    pilotUnattended: false,
    pilotAutoAssign: false,
    staffLoginMaxFailures: 5,
    staffLoginWindowSeconds: 900,
    staffLockoutSeconds: 900,
    staffLoginAddressBurst: 20,
    staffLoginAddressRefillSeconds: 30,
    trustProxy: false,
    staffTwoFactor: 'optional',
    ...overrides,
  };
}

export interface Cloud {
  db: Db;
  config: CloudConfig;
  /** The GHL integration (task ghl-1); absent unless META_LISTER_GHL_ENABLED=1 and the token key is readable. */
  ghl?: GhlRuntime;
}

export type StaffRole = 'platform_admin' | 'tenant_admin' | 'operator';

export interface StaffPrincipal {
  kind: 'staff';
  userId: string;
  tenantId: string | null;
  role: StaffRole;
}

export interface DevicePrincipal {
  kind: 'device';
  deviceId: string;
  tenantId: string;
  dealershipId: string;
}
