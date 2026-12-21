// GHL salesperson routes (issue #362, owner directive 2026-12-06, workstreams 3 and 5). One row per (link, account):
// the GHL calendar and GHL user a booking for that Facebook account's buyers goes to, the appointment length, and the
// salesperson's own phone for operational texts (read by #363) with the time staff recorded the salesperson's consent.
//
// Why a table and not the link's details jsonb: 0020's CHECKs refuse any E.164 phone inside the GHL jsonb columns, and
// the salesperson's notification phone is one. It lives here, in a plain column with its own E.164 CHECK. This is a
// salesperson's (staff) phone, never a buyer's; buyer phones stay only in ghl_lead_sync.
//
// Isolation as in 0020: tenant_id and dealership_id NOT NULL, the pair is a real dealership of the tenant, the link is
// a link of that dealership, and the account is an account of that tenant and dealership (accounts_scope_key, 0012).
//
// - salesperson_name: shown on the dashboard and written into the GHL tags, note and appointment title.
// - ghl_user_id: the GHL user an appointment is assigned to (E-22 assignedUserId). NULL is allowed for a route moved from
//   an old mapping without a user; the cloud refuses to book a real buyer on a route without one.
// - appointment_minutes: the appointment length (owner default 30, G3).
// - notify_phone_e164 / notify_consent_at: the consent time needs a phone.
// - enabled: a disabled route is kept for the record and never used.
//
// Data move: each well-formed entry of ghl_location_links.details.calendars_by_account (ghl-13, {account_id:
// {calendar_id, user_id?}}) whose account belongs to the link's dealership becomes an enabled route, named after the
// account; the old key is then removed from details, so there is one source. A malformed entry (an id that is not a
// GHL id) was never used for booking (accountCalendarOf returned INVALID) and is not moved.
const GHL_ID = '^[A-Za-z0-9_-]{1,100}$';

export const sql = /* sql */ `
CREATE TABLE ghl_salesperson_routes (
  route_id            text PRIMARY KEY,
  tenant_id           text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id       text NOT NULL,
  link_id             text NOT NULL,
  account_id          text NOT NULL,
  salesperson_name    text NOT NULL CONSTRAINT ghl_routes_salesperson_name CHECK (length(btrim(salesperson_name)) BETWEEN 1 AND 120),
  ghl_user_id         text CONSTRAINT ghl_routes_ghl_user_id CHECK (ghl_user_id ~ '${GHL_ID}'),
  calendar_id         text NOT NULL CONSTRAINT ghl_routes_calendar_id CHECK (calendar_id ~ '${GHL_ID}'),
  appointment_minutes integer NOT NULL DEFAULT 30 CONSTRAINT ghl_routes_appointment_minutes CHECK (appointment_minutes BETWEEN 5 AND 480),
  notify_phone_e164   text CONSTRAINT ghl_routes_notify_phone_e164 CHECK (notify_phone_e164 ~ '^[+][1-9][0-9]{6,14}$'),
  notify_consent_at   timestamptz,
  enabled             boolean NOT NULL DEFAULT true,
  created_by          text REFERENCES staff_users(user_id),
  updated_by          text REFERENCES staff_users(user_id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ghl_routes_dealership_fk FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CONSTRAINT ghl_routes_link_fk FOREIGN KEY (link_id, dealership_id) REFERENCES ghl_location_links(link_id, dealership_id),
  CONSTRAINT ghl_routes_account_fk FOREIGN KEY (account_id, tenant_id, dealership_id) REFERENCES accounts(account_id, tenant_id, dealership_id),
  CONSTRAINT ghl_routes_consent_needs_phone CHECK (notify_consent_at IS NULL OR notify_phone_e164 IS NOT NULL),
  CONSTRAINT ghl_routes_one_per_account UNIQUE (link_id, account_id)
);
CREATE INDEX ghl_routes_account ON ghl_salesperson_routes(account_id);
CREATE INDEX ghl_routes_tenant ON ghl_salesperson_routes(tenant_id, dealership_id);

INSERT INTO ghl_salesperson_routes (route_id, tenant_id, dealership_id, link_id, account_id, salesperson_name, ghl_user_id, calendar_id)
SELECT 'gsr_' || substr(md5(l.link_id || ':' || a.account_id), 1, 25), l.tenant_id, l.dealership_id, l.link_id, a.account_id,
       COALESCE(NULLIF(btrim(left(a.display_name, 120)), ''), a.account_id), e.value->>'user_id', e.value->>'calendar_id'
  FROM ghl_location_links l
  CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(l.details->'calendars_by_account') = 'object'
                                     THEN l.details->'calendars_by_account' ELSE '{}'::jsonb END) AS e
  JOIN accounts a ON a.account_id = e.key AND a.tenant_id = l.tenant_id AND a.dealership_id = l.dealership_id
 WHERE jsonb_typeof(e.value) = 'object'
   AND jsonb_typeof(e.value->'calendar_id') = 'string' AND e.value->>'calendar_id' ~ '${GHL_ID}'
   AND (e.value->'user_id' IS NULL OR (jsonb_typeof(e.value->'user_id') = 'string' AND e.value->>'user_id' ~ '${GHL_ID}'))
ON CONFLICT (link_id, account_id) DO NOTHING;

UPDATE ghl_location_links SET details = details - 'calendars_by_account', updated_at = now() WHERE details ? 'calendars_by_account';
`;
