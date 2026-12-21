# D52: One assistant for every dealership; dealerships differ only by a few fields

- **ID:** D52
- **Date:** 2026-12-01
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D52; added in commit adbabc6 (2026-12-01).

## Decision

**One assistant for every dealership; a dealership differs only by a few custom fields (dealership fields, not per-dealership configurations).** Owner direction, 2026-12-01, in summary: this is for the main assistant, not per dealership; one assistant configured to handle every dealership onboarded, using basic custom fields for what differs, plus the plumbing for the vehicle itself. Meaning: (a) one global assistant configuration (ai-4 global scope) serves every dealership we onboard; (b) a dealership differs only by a few plain-text fields: the fixed keys dealership_name, dealership_city, dealership_address, dealership_phone, dealership_website, hours, sender_role and at most 20 custom keys, each one line of at most 300 characters, never a secret; (c) the global instructions and examples use `{{key}}` placeholders that the dealership's fields fill, and a line or an example whose placeholder is unset is left out; (d) the fields are shown to the model as facts, not instructions; (e) the vehicle side (the plumbing for the vehicle itself) shows only what inventory really stores, and "not on file" for anything missing; (f) the ai-4 dealership overrides stay for exceptions. Nothing here loosens the price, credit, trade-in or booking rules, switches the runtime on or adds a provider key.

## Notes and precedence

2026-12-01, owner in the program backlog brief, summarized above. Recorded by ai-7-dealership-fields (`src/cloud/assistant/dealership-fields.ts`, migration 0035, `docs/ops/ASSISTANT_FIELDS.md`)
