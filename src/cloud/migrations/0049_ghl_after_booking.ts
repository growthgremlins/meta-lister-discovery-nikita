// GHL after a verified booking (issue #363): the salesperson text as a ledger operation, and the staff contacts it goes to.
//
// - ghl_operations takes a new kind SALESPERSON_NOTIFY, and a new subject kind STAFF: the subject is the salesperson
//   (route:<link_id>:<account_id>), never a lead, so lead_id stays NULL (ghl_ops_subject) and the platform wall of the
//   lead path does not apply. A STAFF row is always a SALESPERSON_NOTIFY row and the other way round. The existing CHECKs
//   still hold for it: no phone or email anywhere in payload, result or details (the text and the phone are built when
//   the text is sent, never stored), and only on a sandbox link (ghl_ops_leads_only_sandbox: STAFF is not SYNTHETIC).
// - ghl_staff_contacts: the GHL contact Dreidas created or matched for one salesperson (tag "Dreidas Staff", never
//   "Dreidas Marketplace"), per sending link. The gateway sends a text only to a contact recorded here, and never to a
//   lead's contact. It keeps a sha256 of the phone the contact was matched on, never the phone itself (the phone lives in
//   ghl_salesperson_routes.notify_phone_e164, issue #362).
// - ghl_notify_settings: which GHL link sends a dealership's salesperson texts. Absent: the appointment's own link.
//   The sending number and its SMS registration may live in another location of the same tenant.
const GHL_ID = '^[A-Za-z0-9_-]{1,100}$';

export const sql = /* sql */ `
ALTER TABLE ghl_operations DROP CONSTRAINT ghl_operations_kind_check;
ALTER TABLE ghl_operations ADD CONSTRAINT ghl_operations_kind_check
  CHECK (kind IN ('CONTACT_CREATE', 'CONTACT_FILL', 'CONTACT_TAG', 'CONTACT_NOTE', 'OPPORTUNITY_CREATE', 'OPPORTUNITY_STAGE',
                  'APPOINTMENT_CREATE', 'APPOINTMENT_CANCEL', 'SALESPERSON_NOTIFY'));
ALTER TABLE ghl_operations DROP CONSTRAINT ghl_operations_subject_kind_check;
ALTER TABLE ghl_operations ADD CONSTRAINT ghl_operations_subject_kind_check CHECK (subject_kind IN ('LEAD', 'SYNTHETIC', 'STAFF'));
ALTER TABLE ghl_operations ADD CONSTRAINT ghl_ops_staff_is_notify CHECK ((subject_kind = 'STAFF') = (kind = 'SALESPERSON_NOTIFY'));

CREATE TABLE ghl_staff_contacts (
  staff_contact_id text PRIMARY KEY,
  tenant_id        text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id    text NOT NULL,          -- the sending link's dealership
  link_id          text NOT NULL,          -- the sending link
  ghl_location_id  text NOT NULL CHECK (ghl_location_id ~ '${GHL_ID}'),
  route_link_id    text NOT NULL,          -- the salesperson route's link (the dealership's own)
  account_id       text NOT NULL,          -- the salesperson's Facebook account
  ghl_contact_id   text NOT NULL CHECK (ghl_contact_id ~ '${GHL_ID}'),
  phone_sha256     text NOT NULL CHECK (phone_sha256 ~ '^[0-9a-f]{64}$'),
  match_basis      text NOT NULL CHECK (match_basis IN ('CREATED', 'DUPLICATE_PHONE')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ghl_staff_contacts_dealership_fk FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CONSTRAINT ghl_staff_contacts_link_fk FOREIGN KEY (link_id, dealership_id) REFERENCES ghl_location_links(link_id, dealership_id),
  CONSTRAINT ghl_staff_contacts_one_per_salesperson UNIQUE (link_id, route_link_id, account_id)
);
-- Not unique: two salespeople whose routes share one notify phone share one GHL contact (review B1 on PR #366).
CREATE INDEX ghl_staff_contacts_contact ON ghl_staff_contacts(link_id, ghl_contact_id);
CREATE INDEX ghl_staff_contacts_tenant ON ghl_staff_contacts(tenant_id, dealership_id);

CREATE TABLE ghl_notify_settings (
  dealership_id  text PRIMARY KEY,
  tenant_id      text NOT NULL REFERENCES tenants(tenant_id),
  notify_link_id text NOT NULL REFERENCES ghl_location_links(link_id),
  updated_by     text REFERENCES staff_users(user_id),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ghl_notify_settings_dealership_fk FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id)
);
`;
