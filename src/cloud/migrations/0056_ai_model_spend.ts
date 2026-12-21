// The daily AI model spending cap (#489, owner 2026-12-12: "an initial enforceable $10/day model spending limit").
// Two tables, written only by assistant/runtime/spend.ts:
//
//  - model_spend_days: one row per UTC day for the whole cloud (the cap is per cloud deployment, across tenants). Its
//    spent_micros is the settled cost of the day's calls plus the worst case of the calls still in flight, in
//    millionths of a US dollar. A call reserves its worst case with one conditional UPDATE of this row inside a
//    transaction, so two concurrent calls cannot both pass the last of the budget. calls and refused count the calls
//    sent and the calls refused before any provider request.
//  - model_calls: one row per call that passed the cap: ids, model, token counts, cost and times. Never the prompt, the
//    answer or the key. state: RESERVED (in flight, or the process stopped during the call: the worst case stays
//    counted), SETTLED (cost from the provider's reported usage), KEPT_WORST_CASE (sent, usage unknown), RELEASED
//    (nothing was sent, cost 0).
export const sql = /* sql */ `
CREATE TABLE model_spend_days (
  day          date PRIMARY KEY,
  spent_micros bigint NOT NULL DEFAULT 0 CHECK (spent_micros >= 0),
  calls        integer NOT NULL DEFAULT 0,
  refused      integer NOT NULL DEFAULT 0,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE model_calls (
  call_id          text PRIMARY KEY,
  day              date NOT NULL REFERENCES model_spend_days(day),
  tenant_id        text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id    text REFERENCES dealerships(dealership_id),
  device_id        text,
  account_id       text,
  correlation_id   text,
  feature          text NOT NULL CHECK (feature IN ('REPLY_DRAFT', 'OPERATOR_ASSIST', 'PHOTO_CHECK')),
  api              text NOT NULL CHECK (api IN ('anthropic', 'openai')),
  model            text NOT NULL,
  state            text NOT NULL CHECK (state IN ('RESERVED', 'SETTLED', 'KEPT_WORST_CASE', 'RELEASED')),
  reserved_micros  bigint NOT NULL CHECK (reserved_micros >= 0),
  cost_micros      bigint CHECK (cost_micros >= 0),
  input_tokens     integer,
  output_tokens    integer,
  reasoning_tokens integer,
  outcome          text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  settled_at       timestamptz
);
CREATE INDEX model_calls_day ON model_calls (day, created_at);
CREATE INDEX model_calls_tenant ON model_calls (tenant_id, dealership_id, created_at);
`;
