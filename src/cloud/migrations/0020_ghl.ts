// The GoHighLevel (GHL) integration's schema (program task ghl-0-schema, from the owner's GHL program brief of
// 2026-11-12; decision D12). Design reference: docs/specs/GHL_INTEGRATION_SPEC.md v0.2 (DRAFT) sections 3.2, 4.1, 5.6,
// 7.4, 11-12, 15.2 and 16.1. The spec proposed id 0005_ghl; this program uses 0020-0029. Adapted to this repo: auth
// mode A only (one sub-account Private Integration Token, PIT, per location) and polling only. There is no OAuth,
// webhook or agency table. The master-spec tables the spec builds on (lead engine, exceptions, appointments) are not
// in this repo, so the GHL schema owns its equivalents (ghl_appointments, ghl_attention). Later
// GHL tasks build on this schema and do not change it; the details jsonb columns are their room to grow.
// No master table gains or loses a column. Audit rows go to the existing audit_events table.
//
// Isolation (spec 3.2, rules X1-X5). Every GHL table has tenant_id and dealership_id NOT NULL, and the pair must be a
// real dealership of that tenant: FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships, through the pair key
// dealerships_scope_key that 0010_inventory already added. A row that names a link references the link's
// (link_id, dealership_id), plus ghl_location_id where the row has one (and environment, see below), so it can neither
// point at another dealership's link nor name a location other than its link's. Leads, vehicles, listings and messages
// gain (id, dealership_id) pair keys (additive constraints on columns that already exist; the first column is the
// primary key, so no existing row can violate them), and GHL rows reference those pairs, so a row of dealership A
// cannot point at dealership B's lead. Foreign keys are MATCH SIMPLE: a NULL reference (an operation without a lead)
// checks nothing. References to staff_users stay single-column: a platform admin may act for any tenant.
//
// Subjects and the environment wall (safety rule 2). A GHL write is about a subject: a LEAD (subject_ref = lead_id,
// testmarket leads on sandbox links only) or a SYNTHETIC verification subject that the operator tool creates (lead_id
// NULL). A production link accepts writes only in SYNTHETIC_ONLY mode; there is no mode that sends real Marketplace
// leads. The schema holds this wall twice. The link CHECK refuses TESTMARKET write mode on a production link. Every row
// that can carry a lead (ghl_operations, ghl_contacts, ghl_appointments, ghl_opportunities, ghl_lead_sync,
// ghl_lead_opportunities) copies its link's environment through the link key (link_id, dealership_id[,
// ghl_location_id], environment), and a CHECK refuses a LEAD subject unless that environment is sandbox. A row cannot
// claim sandbox for a production link (the foreign key fails), and a link's environment cannot change while rows point
// at it (the same foreign key refuses the update). The cloud still checks the lead's platform and the link's state and
// write mode before it prepares any write; those change at run time and are not schema rules.
//
// Buyer phone and email (spec 20). ghl_lead_sync is the only table that stores them. ghl_operations.payload is the
// request as built, except that a buyer phone or email never appears in it: in its place the payload holds
// {"ref": "ghl_lead_sync", "sha256": <hex of the normalized value>}, and the runner fills the value in from the lead's
// ghl_lead_sync row when it sends, and sends only if its sha256 still matches. payload_hash is
// sha256(canonicalJson(payload)) as spec 16.1 says, so it covers the values through their hashes. Responses are
// stored redacted (result). A CHECK on the free-form columns (payload, result, the details of the rows that concern a
// buyer, attention texts, failure reasons, operation keys and dedupe scopes) refuses any string value or object key,
// at any depth, that contains an E.164 phone or an email address. ghl_contacts keeps only sha256 hashes. One
// exception: in the payload of a SYNTHETIC operation, a string value that is exactly an address at example.com,
// example.net or example.org (domains RFC 2606 reserves, so no buyer has one) is accepted, because the operator tool's
// synthetic test contact (ghl-5) may carry one. Phones, object keys, addresses inside a longer text, every other
// column and every lead's payload stay strict.
//
// Constraint names. The rules a caller can break carry names of the form <prefix>_<rule>, with the prefixes ghl_links_,
// ghl_credentials_, ghl_appointments_, ghl_ops_, ghl_contacts_, ghl_lead_sync_, ghl_opportunities_, ghl_lead_opps_,
// ghl_rate_buckets_ and ghl_attention_: for example ghl_ops_dealership_fk, ghl_ops_link_fk and ghl_ops_lead_fk (the
// isolation keys), ghl_ops_leads_only_sandbox (the environment wall), ghl_ops_payload_no_contact (the buyer contact
// guard), ghl_ops_one_per_key and ghl_ops_one_sent_per_scope. Postgres reports the name with the error (SQLSTATE 23503
// foreign key, 23505 unique, 23514 check), so later tasks can map a refusal to its rule. Primary keys keep
// <table>_pkey, and a plain value check on one column (a list of values, a format, a range) keeps
// <table>_<column>_check. Unique keys that only serve as foreign key targets, and the references to tenants and
// staff_users, keep their default names too.
//
// Ids use these prefixes: gll_ link, gcr_ credential, gop_ operation, gct_ contact row, gor_ opportunity row,
// gap_ appointment, gat_ attention item.
//
// - ghl_location_links: one authorized GHL location per dealership, created already mapped by an admin (mode A).
//   At most one link that is not DISABLED per location (G5) and per dealership. write_mode starts OFF (read-only).
//   TESTMARKET is allowed only on a sandbox link. auto_sync_trigger ENGAGED is a provisional pilot policy, not a sales
//   rule. The setup the operator made in GHL (pipeline, the four stage ids, calendar, custom fields) is stored as ids
//   with the location name and timezone last verified by a read; last_verification is a redacted summary of that read.
// - ghl_credentials: the PIT, only as AES-256-GCM ciphertext with its 12-byte IV and 16-byte tag. The key comes from a
//   key file given to the cloud process (key_id names it), never from the database. aad records the additional data
//   the ciphertext is bound to, and it must name the row's link and location. token_fingerprint is a short sha256 hex
//   prefix for display and rotation. One ACTIVE and one ROTATING (a new token being validated) per location, as spec
//   4.1 keys it, across links: after a relink, the new link can hold a live token only once the old link's token is
//   REVOKED. The runtime rule (ghl-1) is that disabling or relinking a link revokes its tokens in the same transaction,
//   and that rotation revokes the old token before it promotes the new one (a partial unique index is not deferrable);
//   the index makes a missed step fail. REVOKED rows keep no ciphertext. There is no plaintext token column anywhere.
// - ghl_operations: the write ledger of spec 16.1. Committed PREPARED before any HTTP request (G1); attempt_no is the
//   fencing token (every transition is UPDATE ... WHERE state = $from AND attempt_no = $attempt); UNKNOWN is never
//   re-sent, only a read resolves it (G2). One SENT row per (location, dedupe_scope). Terminal states set finished_at.
//   An operation that names an appointment must share its link, dealership and subject (ghl_ops_appointment_fk), so
//   one lead's operation can never book or cancel another lead's appointment.
// - ghl_contacts: which GHL contact a subject maps to on a link (spec 5.6), with sha256 hashes of the normalized phone
//   and email, never the values. Several subjects may share a contact; a subject never maps to two on one link.
// - ghl_lead_sync: one row per lead and link: the sync status and the buyer contact facts a caller supplied (display
//   name, E.164 phone, email) with their provenance (a source message or a staff user). It is the only GHL table that
//   stores buyer phone or email.
// - ghl_opportunities and ghl_lead_opportunities (spec 7.4, GD17 option A): one opportunity per contact per pipeline
//   on a link, shared by that contact's leads. Stage, status and pipeline as last read, our last written stage, and a
//   staff_changed flag (staff took it over: we never move it again).
// - ghl_appointments: replaces the master appointments table for GHL bookings, with the columns spec 12.3 adds to it
//   (verified_status is its external_status). At most one open appointment (REQUESTED, BOOKING, BOOKED, UNKNOWN) per
//   subject, so per lead; one row per caller booking request (idempotency). BOOKED only with the GHL event id and a
//   verified read-back that matched it (match_basis, rule M of spec 12.1). The later reads (V2 and V4 of spec 12.2; V3
//   is a webhook, and this repo polls) record the event's start and end as GHL reports them, last_checked_at and
//   changed_externally; ghl_appointments_recheck finds the BOOKED rows to read again by start time. CLOSED means the slot
//   has ended and the appointment is no longer open: closed_at is set, at or after slot_end, and the outcome GHL last
//   reported (showed, noshow, confirmed and so on) stays in verified_status. Only a verified booking closes: a CLOSED
//   row keeps the contact, event id, verified_at and match_basis of its BOOKED state. A CLOSED row is neither open (the
//   subject may book again) nor read again. CANCELLED, SLOT_TAKEN and FAILED are not open either. Operations reference
//   an appointment through (appointment_id, link_id, dealership_id, subject_kind, subject_ref), see ghl_operations.
// - ghl_rate_buckets (spec 15.2): the shared limiter counters, keyed by location and then by link. G5 allows one live
//   link per location, so the live link's rows are the location's counters. When a location is linked again (the
//   old link DISABLED, the new one perhaps another dealership's or tenant's), the new link starts its own rows and the
//   rate-limit headers (remaining_hint) correct its estimate; the old link's rows stay with the old tenant and are
//   never re-pointed, so no counter row is shared across tenants.
// - ghl_attention: open items for an operator (kinds such as GHL_AUTH_REQUIRED, GHL_SCOPE_MISSING, GHL_CONFIG_MISSING,
//   GHL_TIMEZONE_MISMATCH, GHL_OP_UNKNOWN, GHL_DIVERGED, GHL_STAFF_CHANGED, GHL_NOT_SENT_EXHAUSTED,
//   GHL_BOOKING_UNKNOWN). The kind is checked by form (GHL_ and capitals) so later tasks can add kinds without DDL.
//   open_key keeps one open item per problem.

// What a buyer phone (E.164) or email address looks like inside a text. Written without backslashes, so the same
// text works in a SQL string and a jsonpath string.
const PHONE = '[+][1-9][0-9]{6,14}';
const EMAIL = '[^@[:space:]]+@[^@[:space:]]+[.][A-Za-z]{2,}';
const CONTACT_LIKE = `@ like_regex "${PHONE}" || @ like_regex "${EMAIL}"`;
// A whole string that is an address at a domain RFC 2606 reserves (example.com, .net or .org), which no buyer can
// have. No "+" in the local part, so no phone can hide in it. Matched without regard to case.
const EXAMPLE_ADDRESS = '^[A-Za-z0-9._-]{1,64}@example[.](com|net|org)$';
const NO_CONTACT_KEY = `$.** ? (@.type() == "object").keyvalue().key ? (${CONTACT_LIKE})`;
/** CHECK body: no string value and no object key in the jsonb column, at any depth, contains a buyer phone or email. */
const noContactInJson = (column: string) =>
  `NOT jsonb_path_exists(${column}, '$.** ? (@.type() == "string" && (${CONTACT_LIKE}))')` +
  ` AND NOT jsonb_path_exists(${column}, '${NO_CONTACT_KEY}')`;
/** The same, except that a string value that is exactly a reserved example address is accepted (synthetic subjects). */
const noContactInJsonButExampleAddress = (column: string) =>
  `NOT jsonb_path_exists(${column}, '$.** ? (@.type() == "string" && (${CONTACT_LIKE}) && !(@ like_regex "${EXAMPLE_ADDRESS}" flag "i"))')` +
  ` AND NOT jsonb_path_exists(${column}, '${NO_CONTACT_KEY}')`;
/** CHECK body: the text column contains no buyer phone or email. */
const noContactInText = (column: string) => `${column} !~ '${PHONE}' AND ${column} !~ '${EMAIL}'`;

export const sql = /* sql */ `
ALTER TABLE leads    ADD CONSTRAINT leads_id_dealership    UNIQUE (lead_id, dealership_id);
ALTER TABLE vehicles ADD CONSTRAINT vehicles_id_dealership UNIQUE (vehicle_id, dealership_id);
ALTER TABLE listings ADD CONSTRAINT listings_id_dealership UNIQUE (listing_id, dealership_id);
ALTER TABLE messages ADD CONSTRAINT messages_id_dealership UNIQUE (message_id, dealership_id);

CREATE TABLE ghl_location_links (
  link_id                      text PRIMARY KEY,
  tenant_id                    text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id                text NOT NULL,
  -- GHL ids go into URL paths, so only plain id characters are accepted.
  ghl_location_id              text NOT NULL CHECK (ghl_location_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  environment                  text NOT NULL CHECK (environment IN ('sandbox', 'production')),
  state                        text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'PAUSED', 'DISABLED')),
  paused_reason                text,
  write_mode                   text NOT NULL DEFAULT 'OFF' CHECK (write_mode IN ('OFF', 'SYNTHETIC_ONLY', 'TESTMARKET')),
  auto_sync_trigger            text NOT NULL DEFAULT 'NONE' CHECK (auto_sync_trigger IN ('NONE', 'ENGAGED')),
  location_name                text,         -- as GHL last reported it
  location_timezone            text,         -- as GHL last reported it; compared with dealerships.timezone
  verified_at                  timestamptz,  -- the last verification read that passed
  last_verification            jsonb CHECK (last_verification IS NULL OR jsonb_typeof(last_verification) = 'object'),  -- redacted
  pipeline_id                  text,
  stage_new_lead_id            text,
  stage_engaged_id             text,
  stage_appointment_booked_id  text,
  stage_appointment_completed_id text,
  calendar_id                  text,
  lead_ref_custom_field_id     text,         -- the contact custom field that holds the Dreidas lead reference
  opportunity_custom_field_ids jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(opportunity_custom_field_ids) = 'object'),
  appointment_status_on_create text NOT NULL DEFAULT 'confirmed' CHECK (appointment_status_on_create IN ('new', 'confirmed')),  -- GD14
  created_by                   text NOT NULL REFERENCES staff_users(user_id),
  updated_by                   text REFERENCES staff_users(user_id),
  disabled_at                  timestamptz,
  details                      jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  created_at                   timestamptz NOT NULL DEFAULT now(),
  updated_at                   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ghl_links_dealership_fk FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CONSTRAINT ghl_links_testmarket_only_sandbox CHECK (write_mode <> 'TESTMARKET' OR environment = 'sandbox'),
  -- Stage ids only make sense inside a pipeline.
  CONSTRAINT ghl_links_stages_need_pipeline
    CHECK (pipeline_id IS NOT NULL OR num_nonnulls(stage_new_lead_id, stage_engaged_id, stage_appointment_booked_id, stage_appointment_completed_id) = 0),
  UNIQUE (link_id, dealership_id),
  UNIQUE (link_id, dealership_id, environment),                   -- target of ghl_lead_opportunities' link key
  UNIQUE (link_id, dealership_id, ghl_location_id),               -- target of the link key of rows without a lead
  UNIQUE (link_id, dealership_id, ghl_location_id, environment)   -- target of the link key of rows that can carry a lead
);
CREATE UNIQUE INDEX ghl_links_one_per_location ON ghl_location_links(ghl_location_id) WHERE state <> 'DISABLED';
CREATE UNIQUE INDEX ghl_links_one_per_dealership ON ghl_location_links(dealership_id) WHERE state <> 'DISABLED';
CREATE INDEX ghl_links_tenant ON ghl_location_links(tenant_id, created_at);

CREATE TABLE ghl_credentials (
  credential_id     text PRIMARY KEY,
  tenant_id         text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id     text NOT NULL,
  link_id           text NOT NULL,
  ghl_location_id   text NOT NULL,
  kind              text NOT NULL DEFAULT 'PIT_LOCATION' CHECK (kind IN ('PIT_LOCATION')),
  token_ciphertext  bytea,        -- AES-256-GCM; NULL only when REVOKED
  token_iv          bytea CHECK (octet_length(token_iv) = 12),
  token_auth_tag    bytea CHECK (octet_length(token_auth_tag) = 16),
  key_id            text NOT NULL,  -- which key file wrote the ciphertext
  aad               text NOT NULL,  -- the additional data the ciphertext is bound to
  token_fingerprint text NOT NULL CHECK (token_fingerprint ~ '^[0-9a-f]{8,16}$'),  -- short sha256 hex prefix, display only
  state             text NOT NULL CHECK (state IN ('ACTIVE', 'ROTATING', 'REVOKED', 'INVALID')),
  verified_scopes   jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(verified_scopes) = 'array'),  -- from read probes
  last_validated_at timestamptz,
  last_auth_error   text,           -- status code and GHL's message only, never a token
  rotation_due_at   timestamptz,    -- HighLevel recommends rotating a PIT every 90 days
  replaced_by       text,           -- the credential that replaced this one, on the same link
  created_by        text REFERENCES staff_users(user_id),
  revoked_at        timestamptz,
  details           jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ghl_credentials_dealership_fk FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CONSTRAINT ghl_credentials_link_fk FOREIGN KEY (link_id, dealership_id, ghl_location_id)
    REFERENCES ghl_location_links(link_id, dealership_id, ghl_location_id),
  UNIQUE (credential_id, link_id),
  CONSTRAINT ghl_credentials_replaced_by_fk FOREIGN KEY (replaced_by, link_id) REFERENCES ghl_credentials(credential_id, link_id),
  CONSTRAINT ghl_credentials_replaced_by_other CHECK (replaced_by IS NULL OR replaced_by <> credential_id),
  -- A revoked credential keeps no ciphertext; every other state keeps all three parts.
  CONSTRAINT ghl_credentials_ciphertext_by_state
    CHECK (CASE WHEN state = 'REVOKED' THEN num_nonnulls(token_ciphertext, token_iv, token_auth_tag) = 0
                ELSE num_nonnulls(token_ciphertext, token_iv, token_auth_tag) = 3 END),
  CONSTRAINT ghl_credentials_aad_binds_link CHECK (position(link_id IN aad) > 0 AND position(ghl_location_id IN aad) > 0)
);
-- One ACTIVE token per location, and at most one new token being validated next to it (spec 4.1 keys it by location).
CREATE UNIQUE INDEX ghl_credentials_one_live_per_location ON ghl_credentials(ghl_location_id, state) WHERE state IN ('ACTIVE', 'ROTATING');

CREATE TABLE ghl_appointments (
  appointment_id     text PRIMARY KEY,
  tenant_id          text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id      text NOT NULL,
  link_id            text NOT NULL,
  ghl_location_id    text NOT NULL,
  environment        text NOT NULL,  -- the link's, through the link key
  subject_kind       text NOT NULL CHECK (subject_kind IN ('LEAD', 'SYNTHETIC')),
  subject_ref        text NOT NULL,
  lead_id            text,
  ghl_contact_id     text,
  calendar_id        text NOT NULL,
  slot_start         timestamptz NOT NULL,
  slot_end           timestamptz NOT NULL,
  location_timezone  text NOT NULL,
  request_id         text NOT NULL,  -- the caller's booking request id (idempotency)
  state              text NOT NULL DEFAULT 'REQUESTED'
                     CHECK (state IN ('REQUESTED', 'BOOKING', 'BOOKED', 'SLOT_TAKEN', 'FAILED', 'UNKNOWN', 'CANCELLED', 'CLOSED')),
  ghl_event_id       text,
  marker             text,           -- ML-xxxxxx, written into the event's title and description
  match_basis        text CHECK (match_basis IN ('MARKER', 'NATURAL_KEY', 'OPERATOR')),  -- how the read-back matched the event (spec 12.1)
  verified_at        timestamptz,    -- the read-back that confirmed the booking (V1)
  verified_status    text,           -- appointmentStatus as last read (spec 12.3 external_status), unknown values kept verbatim
  external_starts_at timestamptz,    -- the event's start and end as GHL last reported them
  external_ends_at   timestamptz,
  last_checked_at    timestamptz,    -- the last verification read (V1, V2 or V4 of spec 12.2)
  changed_externally boolean NOT NULL DEFAULT false,  -- staff moved, cancelled or deleted it in GHL
  approved_by        text NOT NULL CHECK (approved_by IN ('ai', 'operator')),
  approval_ref       text NOT NULL CHECK (length(btrim(approval_ref)) > 0),
  failure_code       text,
  cancelled_at       timestamptz,
  closed_at          timestamptz,    -- when a verified booking was CLOSED, at or after slot_end
  details            jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object')
                     CONSTRAINT ghl_appointments_details_no_contact CHECK (${noContactInJson('details')}),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ghl_appointments_dealership_fk FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CONSTRAINT ghl_appointments_link_fk FOREIGN KEY (link_id, dealership_id, ghl_location_id, environment)
    REFERENCES ghl_location_links(link_id, dealership_id, ghl_location_id, environment),
  CONSTRAINT ghl_appointments_lead_fk FOREIGN KEY (lead_id, dealership_id) REFERENCES leads(lead_id, dealership_id),
  CONSTRAINT ghl_appointments_subject
    CHECK (CASE subject_kind WHEN 'LEAD' THEN lead_id IS NOT NULL AND subject_ref = lead_id ELSE lead_id IS NULL END),
  CONSTRAINT ghl_appointments_leads_only_sandbox CHECK (subject_kind = 'SYNTHETIC' OR environment = 'sandbox'),
  CONSTRAINT ghl_appointments_slot_order CHECK (slot_end > slot_start),
  CONSTRAINT ghl_appointments_contact_before_booking
    CHECK (state NOT IN ('BOOKING', 'BOOKED', 'UNKNOWN', 'CLOSED') OR ghl_contact_id IS NOT NULL),
  -- BOOKED never before a read-back that found the event and matched it, and only such a booking can be CLOSED.
  CONSTRAINT ghl_appointments_booked_verified
    CHECK (state NOT IN ('BOOKED', 'CLOSED') OR (ghl_event_id IS NOT NULL AND verified_at IS NOT NULL AND match_basis IS NOT NULL)),
  -- CLOSED: the slot has ended (see the header).
  CONSTRAINT ghl_appointments_closed_at CHECK ((state = 'CLOSED') = (closed_at IS NOT NULL)),
  CONSTRAINT ghl_appointments_closed_after_slot CHECK (closed_at IS NULL OR closed_at >= slot_end),
  -- GHL reports an event's start and end together.
  CONSTRAINT ghl_appointments_external_times CHECK ((external_starts_at IS NULL) = (external_ends_at IS NULL)),
  CONSTRAINT ghl_appointments_one_per_request UNIQUE (tenant_id, request_id),
  UNIQUE (appointment_id, dealership_id),
  UNIQUE (appointment_id, link_id, dealership_id, subject_kind, subject_ref)  -- target of ghl_ops_appointment_fk
);
CREATE UNIQUE INDEX ghl_appointments_one_open_per_subject ON ghl_appointments(dealership_id, subject_kind, subject_ref)
  WHERE state IN ('REQUESTED', 'BOOKING', 'BOOKED', 'UNKNOWN');
CREATE UNIQUE INDEX ghl_appointments_event ON ghl_appointments(link_id, ghl_event_id) WHERE ghl_event_id IS NOT NULL;
CREATE INDEX ghl_appointments_slot ON ghl_appointments(link_id, calendar_id, slot_start);
CREATE INDEX ghl_appointments_tenant ON ghl_appointments(tenant_id, created_at);
-- The BOOKED appointments to read again 24 h and 2 h before and 2 h after the start (spec 12.2 V2 and V4).
CREATE INDEX ghl_appointments_recheck ON ghl_appointments(slot_start) WHERE state = 'BOOKED';

CREATE TABLE ghl_operations (
  ghl_op_id          text PRIMARY KEY,
  tenant_id          text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id      text NOT NULL,
  link_id            text NOT NULL,
  ghl_location_id    text NOT NULL,
  environment        text NOT NULL,  -- the link's, through the link key
  subject_kind       text NOT NULL CHECK (subject_kind IN ('LEAD', 'SYNTHETIC')),
  subject_ref        text NOT NULL,
  lead_id            text,
  appointment_id     text,
  kind               text NOT NULL CHECK (kind IN ('CONTACT_CREATE', 'CONTACT_FILL', 'CONTACT_TAG', 'CONTACT_NOTE',
                                                   'OPPORTUNITY_CREATE', 'OPPORTUNITY_STAGE',
                                                   'APPOINTMENT_CREATE', 'APPOINTMENT_CANCEL')),
  operation_key      text NOT NULL CONSTRAINT ghl_ops_key_no_contact CHECK (${noContactInText('operation_key')}),
  -- serialization scope, such as cal:<calendar_id> or contact:<location>:<sha256(phone)>
  dedupe_scope       text CONSTRAINT ghl_ops_dedupe_scope_no_contact CHECK (${noContactInText('dedupe_scope')}),
  marker             text,
  -- The request as built; never a token, and never a buyer phone or email (a reference and its sha256; see the header
  -- and ghl_ops_payload_no_contact below).
  payload            jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  payload_hash       text NOT NULL,
  state              text NOT NULL DEFAULT 'PREPARED' CHECK (state IN ('PREPARED', 'SENT', 'ACKNOWLEDGED', 'CONFIRMED',
                                                                       'DIVERGED', 'UNKNOWN', 'REJECTED', 'CANCELLED')),
  attempt_no         integer NOT NULL DEFAULT 0 CHECK (attempt_no >= 0),  -- +1 on PREPARED -> SENT; fences late answers
  not_sent_retries   integer NOT NULL DEFAULT 0 CHECK (not_sent_retries >= 0),
  rearm_count        integer NOT NULL DEFAULT 0 CHECK (rearm_count >= 0),
  priority           integer NOT NULL DEFAULT 1 CHECK (priority BETWEEN 0 AND 3),
  available_at       timestamptz NOT NULL DEFAULT now(),
  executor_id        text,
  sent_lease_until   timestamptz,
  http_status        integer,
  external_id        text,          -- the GHL object id once known
  -- A redacted summary of the response.
  result             jsonb CHECK (result IS NULL OR jsonb_typeof(result) = 'object')
                     CONSTRAINT ghl_ops_result_no_contact CHECK (${noContactInJson('result')}),
  failure_reason     text CONSTRAINT ghl_ops_failure_no_contact CHECK (${noContactInText('failure_reason')}),
  next_reconcile_at  timestamptz,
  reconcile_attempts integer NOT NULL DEFAULT 0 CHECK (reconcile_attempts >= 0),
  last_reconciled_at timestamptz,
  details            jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object')
                     CONSTRAINT ghl_ops_details_no_contact CHECK (${noContactInJson('details')}),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  finished_at        timestamptz,
  CONSTRAINT ghl_ops_dealership_fk FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CONSTRAINT ghl_ops_link_fk FOREIGN KEY (link_id, dealership_id, ghl_location_id, environment)
    REFERENCES ghl_location_links(link_id, dealership_id, ghl_location_id, environment),
  CONSTRAINT ghl_ops_lead_fk FOREIGN KEY (lead_id, dealership_id) REFERENCES leads(lead_id, dealership_id),
  -- An operation names only an appointment of its own link, dealership and subject.
  CONSTRAINT ghl_ops_appointment_fk FOREIGN KEY (appointment_id, link_id, dealership_id, subject_kind, subject_ref)
    REFERENCES ghl_appointments(appointment_id, link_id, dealership_id, subject_kind, subject_ref),
  CONSTRAINT ghl_ops_subject
    CHECK (CASE subject_kind WHEN 'LEAD' THEN lead_id IS NOT NULL AND subject_ref = lead_id ELSE lead_id IS NULL END),
  CONSTRAINT ghl_ops_leads_only_sandbox CHECK (subject_kind = 'SYNTHETIC' OR environment = 'sandbox'),
  CONSTRAINT ghl_ops_appointment_kinds CHECK (kind NOT IN ('APPOINTMENT_CREATE', 'APPOINTMENT_CANCEL') OR appointment_id IS NOT NULL),
  -- A synthetic subject's payload may carry a reserved example address (see the header); nothing else may.
  CONSTRAINT ghl_ops_payload_no_contact
    CHECK (CASE WHEN subject_kind = 'SYNTHETIC' THEN (${noContactInJsonButExampleAddress('payload')})
                ELSE (${noContactInJson('payload')}) END),
  -- A SENT row is always fenced and leased.
  CONSTRAINT ghl_ops_sent_is_leased CHECK (state <> 'SENT' OR (attempt_no > 0 AND executor_id IS NOT NULL AND sent_lease_until IS NOT NULL)),
  CONSTRAINT ghl_ops_finished_at CHECK ((state IN ('CONFIRMED', 'REJECTED', 'DIVERGED', 'CANCELLED')) = (finished_at IS NOT NULL)),
  CONSTRAINT ghl_ops_one_per_key UNIQUE (tenant_id, operation_key),
  UNIQUE (ghl_op_id, dealership_id)
);
CREATE INDEX ghl_ops_ready ON ghl_operations(state, available_at, priority);
CREATE INDEX ghl_ops_reconcile ON ghl_operations(next_reconcile_at) WHERE state IN ('UNKNOWN', 'ACKNOWLEDGED');
CREATE INDEX ghl_ops_link ON ghl_operations(link_id, state);
CREATE INDEX ghl_ops_tenant ON ghl_operations(tenant_id, created_at);
-- At most one write in flight per scope: one appointment create per calendar, one contact create per phone or email.
CREATE UNIQUE INDEX ghl_ops_one_sent_per_scope ON ghl_operations(ghl_location_id, dedupe_scope)
  WHERE state = 'SENT' AND dedupe_scope IS NOT NULL;

CREATE TABLE ghl_contacts (
  contact_row_id  text PRIMARY KEY,
  tenant_id       text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id   text NOT NULL,
  link_id         text NOT NULL,
  ghl_location_id text NOT NULL,
  environment     text NOT NULL,  -- the link's, through the link key
  subject_kind    text NOT NULL CHECK (subject_kind IN ('LEAD', 'SYNTHETIC')),
  subject_ref     text NOT NULL,
  lead_id         text,
  ghl_contact_id  text NOT NULL,
  match_basis     text NOT NULL CHECK (match_basis IN ('CREATED', 'LOCAL_IDENTITY', 'DUPLICATE_EMAIL', 'DUPLICATE_PHONE',
                                                       'DUPLICATE_OTHER', 'MARKER', 'OPERATOR')),
  phone_sha256    text CHECK (phone_sha256 ~ '^[0-9a-f]{64}$'),  -- of the E.164 phone sent or matched on
  email_sha256    text CHECK (email_sha256 ~ '^[0-9a-f]{64}$'),  -- of the normalized email
  state           text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'GONE')),
  ghl_op_id       text,           -- the CONTACT_CREATE operation, when we created it
  verified_at     timestamptz,
  details         jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object')
                  CONSTRAINT ghl_contacts_details_no_contact CHECK (${noContactInJson('details')}),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ghl_contacts_dealership_fk FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CONSTRAINT ghl_contacts_link_fk FOREIGN KEY (link_id, dealership_id, ghl_location_id, environment)
    REFERENCES ghl_location_links(link_id, dealership_id, ghl_location_id, environment),
  CONSTRAINT ghl_contacts_lead_fk FOREIGN KEY (lead_id, dealership_id) REFERENCES leads(lead_id, dealership_id),
  CONSTRAINT ghl_contacts_op_fk FOREIGN KEY (ghl_op_id, dealership_id) REFERENCES ghl_operations(ghl_op_id, dealership_id),
  CONSTRAINT ghl_contacts_subject
    CHECK (CASE subject_kind WHEN 'LEAD' THEN lead_id IS NOT NULL AND subject_ref = lead_id ELSE lead_id IS NULL END),
  CONSTRAINT ghl_contacts_leads_only_sandbox CHECK (subject_kind = 'SYNTHETIC' OR environment = 'sandbox'),
  CONSTRAINT ghl_contacts_one_per_subject UNIQUE (link_id, subject_kind, subject_ref)
);
CREATE INDEX ghl_contacts_external ON ghl_contacts(link_id, ghl_contact_id);
CREATE INDEX ghl_contacts_phone ON ghl_contacts(link_id, phone_sha256) WHERE phone_sha256 IS NOT NULL;
CREATE INDEX ghl_contacts_email ON ghl_contacts(link_id, email_sha256) WHERE email_sha256 IS NOT NULL;

CREATE TABLE ghl_lead_sync (
  lead_id            text NOT NULL,
  link_id            text NOT NULL,
  tenant_id          text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id      text NOT NULL,
  ghl_location_id    text NOT NULL,
  -- The link's, through the link key. Every row here is a lead's, so the link must be a sandbox link.
  environment        text NOT NULL CONSTRAINT ghl_lead_sync_only_sandbox CHECK (environment = 'sandbox'),
  status             text NOT NULL DEFAULT 'NOT_REQUESTED'
                     CHECK (status IN ('NOT_REQUESTED', 'QUEUED', 'IN_PROGRESS', 'SYNCED', 'NEEDS_CONTACT_INFO',
                                       'NEEDS_CONFIGURATION', 'UNKNOWN', 'FAILED', 'STAFF_OWNED')),
  buyer_display_name text CHECK (length(buyer_display_name) BETWEEN 1 AND 200),
  buyer_phone_e164   text CHECK (buyer_phone_e164 ~ '^\\+[1-9][0-9]{6,14}$'),
  buyer_email        text CHECK (length(buyer_email) <= 254 AND buyer_email ~ '^[^@[:space:]]+@[^@[:space:]]+$'),
  source_message_id  text,          -- provenance: the buyer message the facts came from
  contact_facts_by   text REFERENCES staff_users(user_id),  -- provenance: the staff user who entered them
  contact_facts_at   timestamptz,
  facts_request_id   text,          -- the caller's request id for the last facts update (dedupe)
  sync_request_id    text,          -- the caller's request id for the last sync request (dedupe)
  requested_by       text REFERENCES staff_users(user_id),
  requested_at       timestamptz,
  next_attempt_at    timestamptz,
  last_error_code    text,
  ghl_contact_id     text,
  ghl_opportunity_id text,
  synced_at          timestamptz,
  details            jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (lead_id, link_id),
  CONSTRAINT ghl_lead_sync_dealership_fk FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CONSTRAINT ghl_lead_sync_link_fk FOREIGN KEY (link_id, dealership_id, ghl_location_id, environment)
    REFERENCES ghl_location_links(link_id, dealership_id, ghl_location_id, environment),
  CONSTRAINT ghl_lead_sync_lead_fk FOREIGN KEY (lead_id, dealership_id) REFERENCES leads(lead_id, dealership_id),
  CONSTRAINT ghl_lead_sync_message_fk FOREIGN KEY (source_message_id, dealership_id) REFERENCES messages(message_id, dealership_id),
  -- Buyer facts always carry exactly one provenance and its time.
  CONSTRAINT ghl_lead_sync_one_provenance CHECK (num_nonnulls(source_message_id, contact_facts_by) <= 1),
  CONSTRAINT ghl_lead_sync_facts_provenance
    CHECK (num_nonnulls(buyer_display_name, buyer_phone_e164, buyer_email) = 0
           OR (num_nonnulls(source_message_id, contact_facts_by) = 1 AND contact_facts_at IS NOT NULL))
);
CREATE INDEX ghl_lead_sync_due ON ghl_lead_sync(status, next_attempt_at);
CREATE INDEX ghl_lead_sync_tenant ON ghl_lead_sync(tenant_id, updated_at);

CREATE TABLE ghl_opportunities (
  opp_row_id             text PRIMARY KEY,
  tenant_id              text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id          text NOT NULL,
  link_id                text NOT NULL,
  ghl_location_id        text NOT NULL,
  environment            text NOT NULL,  -- the link's, through the link key
  ghl_opportunity_id     text NOT NULL,
  ghl_contact_id         text NOT NULL,
  pipeline_id            text NOT NULL,
  origin                 text NOT NULL CHECK (origin IN ('CREATED', 'EXISTING_OURS', 'EXISTING_FOREIGN', 'OPERATOR')),
  first_subject_kind     text NOT NULL CHECK (first_subject_kind IN ('LEAD', 'SYNTHETIC')),
  first_subject_ref      text NOT NULL,  -- whose vehicle fills the attribution fields
  first_lead_id          text,
  last_read_stage_id     text,
  last_read_status       text,           -- open, won, lost, abandoned; unknown values kept verbatim
  last_read_pipeline_id  text,
  last_read_at           timestamptz,
  last_written_stage_key text CHECK (last_written_stage_key IN ('NEW_LEAD', 'ENGAGED', 'APPOINTMENT_BOOKED', 'APPOINTMENT_COMPLETED')),
  last_written_stage_id  text,
  last_written_at        timestamptz,
  managed                boolean NOT NULL DEFAULT true,   -- false: we only add notes, never move it
  staff_changed          boolean NOT NULL DEFAULT false,  -- staff changed its stage, status or pipeline
  vehicle_id             text,
  listing_id             text,
  vehicle_version        integer,
  verified_at            timestamptz,
  details                jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object')
                         CONSTRAINT ghl_opportunities_details_no_contact CHECK (${noContactInJson('details')}),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ghl_opportunities_dealership_fk FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CONSTRAINT ghl_opportunities_link_fk FOREIGN KEY (link_id, dealership_id, ghl_location_id, environment)
    REFERENCES ghl_location_links(link_id, dealership_id, ghl_location_id, environment),
  CONSTRAINT ghl_opportunities_lead_fk FOREIGN KEY (first_lead_id, dealership_id) REFERENCES leads(lead_id, dealership_id),
  CONSTRAINT ghl_opportunities_vehicle_fk FOREIGN KEY (vehicle_id, dealership_id) REFERENCES vehicles(vehicle_id, dealership_id),
  CONSTRAINT ghl_opportunities_listing_fk FOREIGN KEY (listing_id, dealership_id) REFERENCES listings(listing_id, dealership_id),
  CONSTRAINT ghl_opportunities_subject
    CHECK (CASE first_subject_kind WHEN 'LEAD' THEN first_lead_id IS NOT NULL AND first_subject_ref = first_lead_id
                                   ELSE first_lead_id IS NULL END),
  CONSTRAINT ghl_opportunities_leads_only_sandbox CHECK (first_subject_kind = 'SYNTHETIC' OR environment = 'sandbox'),
  CONSTRAINT ghl_opportunities_foreign_unmanaged CHECK (origin <> 'EXISTING_FOREIGN' OR NOT managed),
  CONSTRAINT ghl_opportunities_staff_unmanaged CHECK (NOT staff_changed OR NOT managed),
  CONSTRAINT ghl_opportunities_written_stage_pair CHECK ((last_written_stage_key IS NULL) = (last_written_stage_id IS NULL)),
  UNIQUE (opp_row_id, link_id, dealership_id),
  CONSTRAINT ghl_opportunities_one_per_ghl_id UNIQUE (link_id, ghl_opportunity_id),
  CONSTRAINT ghl_opportunities_one_per_contact_pipeline UNIQUE (link_id, ghl_contact_id, pipeline_id)  -- GD17 option A
);
CREATE INDEX ghl_opportunities_tenant ON ghl_opportunities(tenant_id, created_at);

-- Which opportunity each lead counts toward on a link. Many leads to one opportunity; one lead to at most one.
CREATE TABLE ghl_lead_opportunities (
  link_id       text NOT NULL,
  lead_id       text NOT NULL,
  tenant_id     text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id text NOT NULL,
  -- The link's, through the link key. Every row here is a lead's, so the link must be a sandbox link.
  environment   text NOT NULL CONSTRAINT ghl_lead_opps_only_sandbox CHECK (environment = 'sandbox'),
  opp_row_id    text NOT NULL,
  linked_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (link_id, lead_id),
  CONSTRAINT ghl_lead_opps_dealership_fk FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CONSTRAINT ghl_lead_opps_link_fk FOREIGN KEY (link_id, dealership_id, environment)
    REFERENCES ghl_location_links(link_id, dealership_id, environment),
  CONSTRAINT ghl_lead_opps_lead_fk FOREIGN KEY (lead_id, dealership_id) REFERENCES leads(lead_id, dealership_id),
  CONSTRAINT ghl_lead_opps_opp_fk FOREIGN KEY (opp_row_id, link_id, dealership_id)
    REFERENCES ghl_opportunities(opp_row_id, link_id, dealership_id)
);
CREATE INDEX ghl_lead_opps_by_opp ON ghl_lead_opportunities(opp_row_id);

CREATE TABLE ghl_rate_buckets (
  ghl_location_id   text NOT NULL,
  bucket_key        text NOT NULL,  -- such as pit:<credential_id> (burst) or pitday (daily, shared by the location)
  kind              text NOT NULL CHECK (kind IN ('burst', 'daily')),
  tenant_id         text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id     text NOT NULL,
  link_id           text NOT NULL,
  limit_max         integer NOT NULL CHECK (limit_max > 0),  -- from the rate-limit headers; defaults 100 and 200000
  window_ms         integer NOT NULL CHECK (window_ms > 0),  -- 10000 or 86400000
  window_started_at timestamptz,
  used              integer NOT NULL DEFAULT 0 CHECK (used >= 0),
  remaining_hint    integer,
  paused_until      timestamptz,
  details           jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ghl_location_id, link_id, bucket_key, kind),  -- see the header: a relinked location gets new rows
  CONSTRAINT ghl_rate_buckets_dealership_fk FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CONSTRAINT ghl_rate_buckets_link_fk FOREIGN KEY (link_id, dealership_id, ghl_location_id)
    REFERENCES ghl_location_links(link_id, dealership_id, ghl_location_id)
);

CREATE TABLE ghl_attention (
  attention_id   text PRIMARY KEY,
  tenant_id      text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id  text NOT NULL,
  link_id        text,
  ghl_op_id      text,
  appointment_id text,
  lead_id        text,
  kind           text NOT NULL CHECK (kind ~ '^GHL_[A-Z0-9_]{2,60}$'),
  severity       text NOT NULL DEFAULT 'warning' CHECK (severity IN ('info', 'warning', 'critical')),
  -- One open item per problem, such as GHL_AUTH_REQUIRED:<link_id>.
  open_key       text CONSTRAINT ghl_attention_open_key_no_contact CHECK (${noContactInText('open_key')}),
  -- Short plain text, never a secret and never a buyer phone or email.
  summary        text NOT NULL CHECK (length(btrim(summary)) > 0)
                 CONSTRAINT ghl_attention_summary_no_contact CHECK (${noContactInText('summary')}),
  opened_at      timestamptz NOT NULL DEFAULT now(),
  resolved_at    timestamptz,
  resolved_by    text REFERENCES staff_users(user_id),  -- NULL when the system resolved it
  resolution     text CONSTRAINT ghl_attention_resolution_no_contact CHECK (${noContactInText('resolution')}),
  details        jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object')
                 CONSTRAINT ghl_attention_details_no_contact CHECK (${noContactInJson('details')}),
  CONSTRAINT ghl_attention_dealership_fk FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CONSTRAINT ghl_attention_link_fk FOREIGN KEY (link_id, dealership_id) REFERENCES ghl_location_links(link_id, dealership_id),
  CONSTRAINT ghl_attention_op_fk FOREIGN KEY (ghl_op_id, dealership_id) REFERENCES ghl_operations(ghl_op_id, dealership_id),
  CONSTRAINT ghl_attention_appointment_fk FOREIGN KEY (appointment_id, dealership_id) REFERENCES ghl_appointments(appointment_id, dealership_id),
  CONSTRAINT ghl_attention_lead_fk FOREIGN KEY (lead_id, dealership_id) REFERENCES leads(lead_id, dealership_id),
  CONSTRAINT ghl_attention_resolved_by_needs_time CHECK (resolved_by IS NULL OR resolved_at IS NOT NULL)
);
CREATE UNIQUE INDEX ghl_attention_one_open ON ghl_attention(dealership_id, open_key) WHERE resolved_at IS NULL AND open_key IS NOT NULL;
CREATE INDEX ghl_attention_open ON ghl_attention(tenant_id, opened_at) WHERE resolved_at IS NULL;
CREATE INDEX ghl_attention_link ON ghl_attention(link_id, opened_at);
`;
