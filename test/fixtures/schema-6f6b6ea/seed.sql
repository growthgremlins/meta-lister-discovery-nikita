-- FIXTURE (task rel-2-upgrade-migration-compat): representative rows as release 6f6b6ea (cloudhost's image
-- meta-lister-pilot:6f6b6ea) wrote them, on the schema of 0001_init.ts and 0002_enrollment.ts in this folder.
-- Synthetic test data only: no real person, dealership, account, key or token. Shapes follow 6f6b6ea's services
-- (src/cloud/services/*.ts at that commit): ids are prefix_ plus lower-case letters and digits, job payloads carry
-- the account target and the sealed listing package, a job that went quiet while SENDING is UNKNOWN with its
-- operation IN_DOUBT, and pairing codes have no id column yet.
--
-- Two placeholders are filled in by test/cloud.upgrade-compat.test.ts before this runs, so no key or password hash is
-- committed: DEVICE_PUBLIC_KEY_PEM in double braces (the paired device's Ed25519 public key; the test holds the private key) and
-- STAFF_PASSWORD_HASH in double braces (hashPassword of a test password). Hashes below are sha256 of plain synthetic strings:
-- device token 'synthetic-device-token-6f6b6ea', staff token 'synthetic-staff-token-6f6b6ea', pairing codes
-- 'TEST-USED-0001', 'TEST-USED-0002', 'TEST-EXPD-0003' and 'TEST-OPEN-0004', photos 'synthetic photo vN pM'.

INSERT INTO tenants (tenant_id, name, created_at) VALUES
  ('ten_6f6b6ea0000000000000001', 'Upgrade Test Tenant', '2026-11-01T14:00:00Z');

INSERT INTO dealerships (dealership_id, tenant_id, name, timezone, created_at) VALUES
  ('dlr_6f6b6ea0000000000000001', 'ten_6f6b6ea0000000000000001', 'Upgrade Test Motors', 'America/Chicago', '2026-11-01T14:01:00Z');

INSERT INTO staff_users (user_id, tenant_id, email, role, password_hash, created_at) VALUES
  ('usr_6f6b6ea0000000000000001', NULL, 'ops@dreidas.test', 'platform_admin', {{STAFF_PASSWORD_HASH}}, '2026-11-01T14:00:00Z'),
  ('usr_6f6b6ea0000000000000002', 'ten_6f6b6ea0000000000000001', 'manager@upgrade-motors.test', 'tenant_admin', {{STAFF_PASSWORD_HASH}}, '2026-11-01T14:02:00Z'),
  ('usr_6f6b6ea0000000000000003', 'ten_6f6b6ea0000000000000001', 'operator@upgrade-motors.test', 'operator', {{STAFF_PASSWORD_HASH}}, '2026-11-01T14:03:00Z');

INSERT INTO staff_tokens (token_hash, user_id, expires_at, created_at) VALUES
  ('e1aa71b89c67e789891ce78311f2b9bf1c98ccf9d24d7297306100a0f447b5ce', 'usr_6f6b6ea0000000000000002', '2026-11-02T02:05:00Z', '2026-11-01T14:05:00Z');

-- The box in service (ACTIVE) and an earlier box that was revoked.
INSERT INTO devices (device_id, tenant_id, dealership_id, name, public_key_pem, status, agent_version, protocol_version,
                     last_seen_at, last_heartbeat, paired_at, revoked_at) VALUES
  ('dev_6f6b6ea0000000000000001', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'g10-test-box',
   {{DEVICE_PUBLIC_KEY_PEM}}, 'ACTIVE', '0.1.0-6f6b6ea', 1, '2026-11-12T18:30:00Z',
   '{"agent_version": "0.1.0-6f6b6ea", "protocol_version": 1, "uptime_s": 86400, "accounts": [{"account_id": "acc_6f6b6ea0000000000000001", "session_state": "LOGGED_IN", "browser": "RUNNING"}, {"account_id": "acc_6f6b6ea0000000000000002", "session_state": "LOGGED_IN", "browser": "RUNNING"}]}',
   '2026-11-01T15:00:00Z', NULL),
  ('dev_6f6b6ea0000000000000002', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'old-test-box',
   'synthetic-revoked-key-not-a-pem', 'REVOKED', '0.1.0-test', 1, '2026-11-01T12:00:00Z', NULL,
   '2026-10-30T10:00:00Z', '2026-11-01T14:30:00Z');

-- No id column: 0013 adds and backfills it. Two used, one expired unused, one unused that is still fresh.
INSERT INTO pairing_codes (code_hash, tenant_id, dealership_id, device_name, created_by, expires_at, used_at, used_by_device_id) VALUES
  ('036af32d30ff940727e6c245fc5491655fa1dec20a4fd2d836e738e9e400467b', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001',
   'g10-test-box', 'usr_6f6b6ea0000000000000001', '2026-11-01T15:10:00Z', '2026-11-01T15:00:00Z', 'dev_6f6b6ea0000000000000001'),
  ('eb67ac3351c674c980920cc272c992f22e7c8a8c92d6f160bbb95b10e0818f74', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001',
   'old-test-box', 'usr_6f6b6ea0000000000000001', '2026-10-30T10:10:00Z', '2026-10-30T10:00:00Z', 'dev_6f6b6ea0000000000000002'),
  ('0760d92201471b1231cbf0952516732f169e4844682b3238ff960ff40e623f72', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001',
   'spare-box', 'usr_6f6b6ea0000000000000002', '2026-11-05T09:15:00Z', NULL, NULL),
  ('26f78ab3146be4798838a1442cb51594df7ef57ba9c08923816e0f48eade82e1', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001',
   'second-box', 'usr_6f6b6ea0000000000000002', now() + interval '15 minutes', NULL, NULL);

INSERT INTO device_challenges (nonce, device_id, expires_at, used_at) VALUES
  ('syntheticnonce6f6b6ea000000000000000001', 'dev_6f6b6ea0000000000000001', '2026-11-12T18:02:00Z', '2026-11-12T18:00:05Z');

-- A device token the old release issued and that has not expired yet.
INSERT INTO device_tokens (token_hash, device_id, expires_at, created_at) VALUES
  ('5bda34cd90126257f0e3f48bb36e57853d4b0053320dbb816f9cbfb88289c3b1', 'dev_6f6b6ea0000000000000001', now() + interval '1 hour', '2026-11-12T18:00:05Z');

INSERT INTO accounts (account_id, tenant_id, dealership_id, device_id, display_name, platform, platform_base_url,
                      external_handle, status, status_reason, auto_reply, created_at, updated_at) VALUES
  ('acc_6f6b6ea0000000000000001', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'dev_6f6b6ea0000000000000001',
   'Sam Test', 'testmarket', 'http://testmarket.test:8090', 'sam_test', 'READY', NULL, true, '2026-11-01T15:05:00Z', '2026-11-01T15:20:00Z'),
  ('acc_6f6b6ea0000000000000002', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'dev_6f6b6ea0000000000000001',
   'Riley Test', 'testmarket', 'http://testmarket.test:8090', 'riley_test', 'READY', NULL, false, '2026-11-01T15:06:00Z', '2026-11-01T15:25:00Z');

INSERT INTO vehicles (vehicle_id, tenant_id, dealership_id, vin, stock_number, year, make, model, trim, mileage, price_cents,
                      description, status, version, created_at, updated_at) VALUES
  ('veh_6f6b6ea0000000000000001', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', '1M8GDM9AXKP000001', 'U1001',
   2021, 'Toyota', 'Camry', 'SE', 42115, 2399500, 'Synthetic test vehicle one.', 'IN_STOCK', 1, '2026-11-02T10:00:00Z', '2026-11-02T10:00:00Z'),
  ('veh_6f6b6ea0000000000000002', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', '1M8GDM9AXKP000002', 'U1002',
   2019, 'Honda', 'Civic', '', 61000, 1750000, 'Synthetic test vehicle two. Price changed twice.', 'IN_STOCK', 3, '2026-11-02T10:05:00Z', '2026-11-10T09:00:00Z'),
  ('veh_6f6b6ea0000000000000003', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', '1M8GDM9AXKP000003', 'U1003',
   2018, 'Ford', 'F-150', 'XLT', 88000, 2650000, 'Synthetic test vehicle three, sold.', 'SOLD', 2, '2026-11-02T10:10:00Z', '2026-11-08T16:00:00Z');

INSERT INTO vehicle_photos (photo_id, tenant_id, vehicle_id, position, sha256, content_type, bytes, created_at) VALUES
  ('pho_6f6b6ea0000000000000001', 'ten_6f6b6ea0000000000000001', 'veh_6f6b6ea0000000000000001', 0,
   '7e29dde818f6c97aafeb6d5b44934bb3cedd56e4ea71c07ceba6e13039b92d13', 'image/png', convert_to('synthetic photo v1 p0', 'UTF8'), '2026-11-02T10:00:00Z'),
  ('pho_6f6b6ea0000000000000002', 'ten_6f6b6ea0000000000000001', 'veh_6f6b6ea0000000000000001', 1,
   'e3bd9e5efab3453f5d75dca19bce119cf272edf927e074619b930544b7ba8f7e', 'image/png', convert_to('synthetic photo v1 p1', 'UTF8'), '2026-11-02T10:00:00Z'),
  ('pho_6f6b6ea0000000000000003', 'ten_6f6b6ea0000000000000001', 'veh_6f6b6ea0000000000000002', 0,
   'd01cdfb79c52e14b9512e445e3552b1acd6651b2f7e3a69f97a8e06bf465c4df', 'image/jpeg', convert_to('synthetic photo v2 p0', 'UTF8'), '2026-11-02T10:05:00Z'),
  ('pho_6f6b6ea0000000000000004', 'ten_6f6b6ea0000000000000001', 'veh_6f6b6ea0000000000000002', 1,
   '506e0755bbec2c2e31a72901b2a6a09a11321efd0cd5196be47f3290407f0e2d', 'image/jpeg', convert_to('synthetic photo v2 p1', 'UTF8'), '2026-11-02T10:05:00Z'),
  ('pho_6f6b6ea0000000000000005', 'ten_6f6b6ea0000000000000001', 'veh_6f6b6ea0000000000000002', 2,
   '5b466315099a09e7675abbfb36ea841a24c78bd5403cfb40702eadecbfce9a52', 'image/jpeg', convert_to('synthetic photo v2 p2', 'UTF8'), '2026-11-02T10:05:00Z');

-- lst ...01 and ...02 are LIVE on Sam; ...03 never got created (its job FAILED); ...04 was retired after the sale.
INSERT INTO listings (listing_id, tenant_id, dealership_id, account_id, vehicle_id, status, external_listing_id, external_url,
                      verified_vehicle_version, last_verified_at, created_at, updated_at) VALUES
  ('lst_6f6b6ea0000000000000001', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'acc_6f6b6ea0000000000000001',
   'veh_6f6b6ea0000000000000001', 'LIVE', 'tm_1001', 'http://testmarket.test:8090/listings/tm_1001', 1, '2026-11-03T11:00:00Z',
   '2026-11-03T10:00:00Z', '2026-11-03T11:00:00Z'),
  ('lst_6f6b6ea0000000000000002', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'acc_6f6b6ea0000000000000001',
   'veh_6f6b6ea0000000000000002', 'LIVE', 'tm_1002', 'http://testmarket.test:8090/listings/tm_1002', 1, '2026-11-03T12:00:00Z',
   '2026-11-03T10:30:00Z', '2026-11-03T12:00:00Z'),
  ('lst_6f6b6ea0000000000000003', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'acc_6f6b6ea0000000000000002',
   'veh_6f6b6ea0000000000000001', 'PENDING_CREATE', NULL, NULL, NULL, NULL, '2026-11-04T09:00:00Z', '2026-11-04T09:00:00Z'),
  ('lst_6f6b6ea0000000000000004', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'acc_6f6b6ea0000000000000002',
   'veh_6f6b6ea0000000000000003', 'RETIRED', 'tm_1004', 'http://testmarket.test:8090/listings/tm_1004', 1, '2026-11-08T17:00:00Z',
   '2026-11-03T13:00:00Z', '2026-11-08T17:00:00Z');

INSERT INTO business_operations (operation_id, tenant_id, dealership_id, account_id, kind, operation_key, target_key, payload,
                                 payload_hash, state, created_at, updated_at) VALUES
  ('op_6f6b6ea0000000000000001', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'acc_6f6b6ea0000000000000001',
   'CREATE_LISTING', 'create_listing:lst_6f6b6ea0000000000000001', 'listing:lst_6f6b6ea0000000000000001',
   '{"account": {"account_id": "acc_6f6b6ea0000000000000001", "platform": "testmarket", "platform_base_url": "http://testmarket.test:8090", "expected_handle": "sam_test"}, "listing": {"listing_id": "lst_6f6b6ea0000000000000001", "vehicle_id": "veh_6f6b6ea0000000000000001", "vehicle_version": 1, "vin": "1M8GDM9AXKP000001", "stock_number": "U1001", "year": 2021, "make": "Toyota", "model": "Camry", "trim": "SE", "mileage": 42115, "price_usd": 23995, "title": "2021 Toyota Camry SE", "description": "Synthetic test vehicle one.", "photos": [{"photo_id": "pho_6f6b6ea0000000000000001", "sha256": "7e29dde818f6c97aafeb6d5b44934bb3cedd56e4ea71c07ceba6e13039b92d13", "content_type": "image/png"}, {"photo_id": "pho_6f6b6ea0000000000000002", "sha256": "e3bd9e5efab3453f5d75dca19bce119cf272edf927e074619b930544b7ba8f7e", "content_type": "image/png"}]}}',
   'synthetic-payload-hash-op1', 'DONE', '2026-11-03T10:00:00Z', '2026-11-03T11:00:00Z'),
  ('op_6f6b6ea0000000000000002', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'acc_6f6b6ea0000000000000001',
   'CREATE_LISTING', 'create_listing:lst_6f6b6ea0000000000000002', 'listing:lst_6f6b6ea0000000000000002',
   '{"account": {"account_id": "acc_6f6b6ea0000000000000001", "platform": "testmarket", "platform_base_url": "http://testmarket.test:8090", "expected_handle": "sam_test"}, "listing": {"listing_id": "lst_6f6b6ea0000000000000002", "vehicle_id": "veh_6f6b6ea0000000000000002", "vehicle_version": 1, "vin": "1M8GDM9AXKP000002", "stock_number": "U1002", "year": 2019, "make": "Honda", "model": "Civic", "trim": "", "mileage": 61000, "price_usd": 18500, "title": "2019 Honda Civic", "description": "Synthetic test vehicle two.", "photos": []}}',
   'synthetic-payload-hash-op2', 'DONE', '2026-11-03T10:30:00Z', '2026-11-03T12:00:00Z'),
  -- The worker went quiet while sending this update: UNKNOWN job, IN_DOUBT operation. Only a read may settle it.
  ('op_6f6b6ea0000000000000003', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'acc_6f6b6ea0000000000000001',
   'UPDATE_LISTING', 'update_listing:lst_6f6b6ea0000000000000002:v2', 'listing:lst_6f6b6ea0000000000000002',
   '{"account": {"account_id": "acc_6f6b6ea0000000000000001", "platform": "testmarket", "platform_base_url": "http://testmarket.test:8090", "expected_handle": "sam_test"}, "listing": {"listing_id": "lst_6f6b6ea0000000000000002", "vehicle_id": "veh_6f6b6ea0000000000000002", "vehicle_version": 2, "vin": "1M8GDM9AXKP000002", "stock_number": "U1002", "year": 2019, "make": "Honda", "model": "Civic", "trim": "", "mileage": 61000, "price_usd": 18000, "title": "2019 Honda Civic", "description": "Synthetic test vehicle two. Price changed.", "photos": []}, "external_listing_id": "tm_1002"}',
   'synthetic-payload-hash-op3', 'IN_DOUBT', '2026-11-06T09:00:00Z', '2026-11-06T09:20:00Z'),
  -- A newer update for the same listing, queued behind the UNKNOWN one: claim must keep holding it back.
  ('op_6f6b6ea0000000000000004', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'acc_6f6b6ea0000000000000001',
   'UPDATE_LISTING', 'update_listing:lst_6f6b6ea0000000000000002:v3', 'listing:lst_6f6b6ea0000000000000002',
   '{"account": {"account_id": "acc_6f6b6ea0000000000000001", "platform": "testmarket", "platform_base_url": "http://testmarket.test:8090", "expected_handle": "sam_test"}, "listing": {"listing_id": "lst_6f6b6ea0000000000000002", "vehicle_id": "veh_6f6b6ea0000000000000002", "vehicle_version": 3, "vin": "1M8GDM9AXKP000002", "stock_number": "U1002", "year": 2019, "make": "Honda", "model": "Civic", "trim": "", "mileage": 61000, "price_usd": 17500, "title": "2019 Honda Civic", "description": "Synthetic test vehicle two. Price changed twice.", "photos": []}, "external_listing_id": "tm_1002"}',
   'synthetic-payload-hash-op4', 'PENDING', '2026-11-10T09:00:00Z', '2026-11-10T09:00:00Z'),
  ('op_6f6b6ea0000000000000005', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'acc_6f6b6ea0000000000000002',
   'CREATE_LISTING', 'create_listing:lst_6f6b6ea0000000000000003', 'listing:lst_6f6b6ea0000000000000003',
   '{"account": {"account_id": "acc_6f6b6ea0000000000000002", "platform": "testmarket", "platform_base_url": "http://testmarket.test:8090", "expected_handle": "riley_test"}, "listing": {"listing_id": "lst_6f6b6ea0000000000000003", "vehicle_id": "veh_6f6b6ea0000000000000001", "vehicle_version": 1, "vin": "1M8GDM9AXKP000001", "stock_number": "U1001", "year": 2021, "make": "Toyota", "model": "Camry", "trim": "SE", "mileage": 42115, "price_usd": 23995, "title": "2021 Toyota Camry SE", "description": "Synthetic test vehicle one.", "photos": []}}',
   'synthetic-payload-hash-op5', 'FAILED', '2026-11-04T09:00:00Z', '2026-11-04T09:05:00Z'),
  ('op_6f6b6ea0000000000000006', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'acc_6f6b6ea0000000000000002',
   'SYNC_INBOX', 'sync_inbox:acc_6f6b6ea0000000000000002:s_6f6b6ea0000000000000001', 'inbox:acc_6f6b6ea0000000000000002',
   '{"account": {"account_id": "acc_6f6b6ea0000000000000002", "platform": "testmarket", "platform_base_url": "http://testmarket.test:8090", "expected_handle": "riley_test"}}',
   'synthetic-payload-hash-op6', 'PENDING', '2026-11-12T18:20:00Z', '2026-11-12T18:20:00Z'),
  ('op_6f6b6ea0000000000000007', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'acc_6f6b6ea0000000000000002',
   'RETIRE_LISTING', 'retire_listing:lst_6f6b6ea0000000000000004', 'listing:lst_6f6b6ea0000000000000004',
   '{"account": {"account_id": "acc_6f6b6ea0000000000000002", "platform": "testmarket", "platform_base_url": "http://testmarket.test:8090", "expected_handle": "riley_test"}, "listing_id": "lst_6f6b6ea0000000000000004", "external_listing_id": "tm_1004", "vin": "1M8GDM9AXKP000003", "stock_number": "U1003"}',
   'synthetic-payload-hash-op7', 'DONE', '2026-11-08T16:30:00Z', '2026-11-08T17:00:00Z');

INSERT INTO jobs (job_id, tenant_id, dealership_id, device_id, account_id, operation_id, kind, target_key, has_side_effect,
                  schema_version, payload, payload_hash, state, attempt_no, not_sent_retries, lease_expires_at, priority, result,
                  failure_reason, last_completed_attempt, last_completed_outcome, created_at, updated_at, finished_at)
SELECT 'job_' || substr(o.operation_id, 4), o.tenant_id, o.dealership_id, 'dev_6f6b6ea0000000000000001', o.account_id,
       o.operation_id, o.kind, o.target_key, o.kind <> 'SYNC_INBOX', 1, o.payload, o.payload_hash, j.state, j.attempt_no,
       j.not_sent_retries, NULL, 0, j.result::jsonb, j.failure_reason, j.last_completed_attempt, j.last_completed_outcome,
       o.created_at, o.updated_at, j.finished_at::timestamptz
FROM business_operations o JOIN (VALUES
  ('op_6f6b6ea0000000000000001', 'VERIFIED', 1, 0, '{"external_listing_id": "tm_1001", "external_url": "http://testmarket.test:8090/listings/tm_1001"}', NULL, 1, 'VERIFIED', '2026-11-03T11:00:00Z'),
  ('op_6f6b6ea0000000000000002', 'VERIFIED', 2, 1, '{"external_listing_id": "tm_1002", "external_url": "http://testmarket.test:8090/listings/tm_1002"}', NULL, 2, 'VERIFIED', '2026-11-03T12:00:00Z'),
  ('op_6f6b6ea0000000000000003', 'UNKNOWN', 1, 0, NULL, 'LEASE_EXPIRED_DURING_SEND', NULL, NULL, NULL),
  ('op_6f6b6ea0000000000000004', 'QUEUED', 0, 0, NULL, NULL, NULL, NULL, NULL),
  ('op_6f6b6ea0000000000000005', 'FAILED', 1, 0, NULL, 'LOGGED_OUT', 1, 'FAILED_NOT_SENT', '2026-11-04T09:05:00Z'),
  ('op_6f6b6ea0000000000000006', 'QUEUED', 0, 0, NULL, NULL, NULL, NULL, NULL),
  ('op_6f6b6ea0000000000000007', 'VERIFIED', 1, 0, '{"retired": true}', NULL, 1, 'VERIFIED', '2026-11-08T17:00:00Z')
) AS j(operation_id, state, attempt_no, not_sent_retries, result, failure_reason, last_completed_attempt, last_completed_outcome, finished_at)
  ON j.operation_id = o.operation_id;

INSERT INTO job_events (job_id, attempt_no, seq, event_type, data, occurred_at, received_at) VALUES
  ('job_6f6b6ea0000000000000001', 1, 1, 'BROWSER_READY', '{}', '2026-11-03T10:58:00Z', '2026-11-03T10:58:01Z'),
  ('job_6f6b6ea0000000000000001', 1, 2, 'LISTING_SUBMITTED', '{"external_listing_id": "tm_1001"}', '2026-11-03T10:59:30Z', '2026-11-03T10:59:31Z'),
  ('job_6f6b6ea0000000000000003', 1, 1, 'BROWSER_READY', '{}', '2026-11-06T09:10:00Z', '2026-11-06T09:10:01Z'),
  ('job_6f6b6ea0000000000000003', 1, 2, 'FORM_FILLED', '{"fields": 9}', '2026-11-06T09:11:00Z', '2026-11-06T09:11:01Z');

INSERT INTO messages (message_id, tenant_id, dealership_id, account_id, external_thread_id, external_message_id, direction, body,
                      sent_at, observed_at) VALUES
  ('msg_6f6b6ea0000000000000001', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'acc_6f6b6ea0000000000000001',
   'tm_thread_501', 'tm_msg_9001', 'IN', 'Is the synthetic Camry still available?', '2026-11-05T15:00:00Z', '2026-11-05T15:02:00Z'),
  ('msg_6f6b6ea0000000000000002', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'acc_6f6b6ea0000000000000001',
   'tm_thread_501', 'tm_msg_9002', 'OUT', 'Yes, it is. When would you like to see it?', '2026-11-05T15:03:00Z', '2026-11-05T15:04:00Z'),
  ('msg_6f6b6ea0000000000000003', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'acc_6f6b6ea0000000000000001',
   'tm_thread_501', 'tm_msg_9003', 'IN', 'Saturday morning works.', NULL, '2026-11-05T15:10:00Z');

INSERT INTO leads (lead_id, tenant_id, dealership_id, account_id, external_thread_id, external_listing_id, listing_id, vehicle_id,
                   buyer_handle, first_external_message_id, first_message_body, status, created_at, updated_at) VALUES
  ('lead_6f6b6ea0000000000000001', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'acc_6f6b6ea0000000000000001',
   'tm_thread_501', 'tm_1001', 'lst_6f6b6ea0000000000000001', 'veh_6f6b6ea0000000000000001', 'test_buyer_1', 'tm_msg_9001',
   'Is the synthetic Camry still available?', 'REPLIED', '2026-11-05T15:02:00Z', '2026-11-05T15:04:00Z');

INSERT INTO enrollment_sessions (enrollment_id, tenant_id, dealership_id, account_id, device_id, requested_by, state, prior_status,
                                 prior_status_reason, viewer_ticket_hash, viewer_ticket_user_id, viewer_ticket_expires_at, expires_at,
                                 created_at, started_at, ended_at, end_reason) VALUES
  ('enr_6f6b6ea0000000000000001', 'ten_6f6b6ea0000000000000001', 'dlr_6f6b6ea0000000000000001', 'acc_6f6b6ea0000000000000001',
   'dev_6f6b6ea0000000000000001', 'usr_6f6b6ea0000000000000002', 'COMPLETED', 'PENDING_ENROLLMENT', NULL, NULL, NULL, NULL,
   '2026-11-01T15:40:00Z', '2026-11-01T15:10:00Z', '2026-11-01T15:11:00Z', '2026-11-01T15:20:00Z', 'SIGNED_IN');

INSERT INTO audit_events (audit_id, tenant_id, actor_type, actor_id, action, target, data, at) VALUES
  ('aud_6f6b6ea0000000000000001', 'ten_6f6b6ea0000000000000001', 'staff', 'usr_6f6b6ea0000000000000001', 'PAIRING_CODE_CREATED', 'dlr_6f6b6ea0000000000000001', '{}', '2026-11-01T14:55:00Z'),
  ('aud_6f6b6ea0000000000000002', 'ten_6f6b6ea0000000000000001', 'device', 'dev_6f6b6ea0000000000000001', 'DEVICE_PAIRED', 'dlr_6f6b6ea0000000000000001', '{}', '2026-11-01T15:00:00Z'),
  ('aud_6f6b6ea0000000000000003', 'ten_6f6b6ea0000000000000001', 'staff', 'usr_6f6b6ea0000000000000002', 'LISTING_REQUESTED', 'lst_6f6b6ea0000000000000001', '{}', '2026-11-03T10:00:00Z'),
  ('aud_6f6b6ea0000000000000004', 'ten_6f6b6ea0000000000000001', 'device', 'dev_6f6b6ea0000000000000001', 'JOB_CLAIMED', 'job_6f6b6ea0000000000000003', '{"attempt_no": 1}', '2026-11-06T09:09:00Z'),
  ('aud_6f6b6ea0000000000000005', 'ten_6f6b6ea0000000000000001', 'system', NULL, 'JOB_UNKNOWN', 'job_6f6b6ea0000000000000003', '{"reason": "LEASE_EXPIRED_DURING_SEND"}', '2026-11-06T09:20:00Z'),
  ('aud_6f6b6ea0000000000000006', NULL, 'staff', 'usr_6f6b6ea0000000000000001', 'TENANT_CREATED', 'ten_6f6b6ea0000000000000001', '{}', '2026-11-01T14:00:00Z');
