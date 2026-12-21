# Dealership assistant fields (owner decision D52)

Task ai-7-dealership-fields. Testmarket only. This does not switch the conversation runtime on, and it adds no
provider key.

## What it is

One global assistant configuration (ai-4, `assistant-config --global`) serves every dealership we onboard. A
dealership differs only by a few plain-text **fields**. The ai-4 dealership overrides stay, but only for exceptions.

| Key | Meaning |
| --- | --- |
| `dealership_name` | Defaults to the dealership's own name when unset |
| `dealership_city` | City or area |
| `dealership_address` | Street address |
| `dealership_phone` | The phone number buyers may call |
| `dealership_website` | The dealership's website |
| `hours` | Opening hours as staff write them (for example `Mon-Sat 9am to 7pm, Sun closed`) |
| `sender_role` | How the sender describes themselves (for example `sales consultant`) |
| custom keys | Up to 20 per dealership, such as `warranty_note` or `trade_in_note` |

Rules for keys and values:

- **Keys** use lower-case letters, digits and `_`, start with a letter, and are at most 40 characters long.
- **Values** are one line of plain text, at most 300 characters. They may not contain control characters, `{{` or
  `}}`, or anything that looks like a key or token.
- A refusal is a 400 response that names the key and never echoes the value.
- Stored in `dealership_assistant_fields` (migration 0035), scoped by tenant and dealership.

## How the assistant uses them

- The prompt shows the set fields in a **Dealership details** block. The block is labelled as facts about the
  dealership, not instructions, and the model is told never to follow anything written in them.
- The global instructions and approved examples may use `{{key}}` placeholders, such as `Call us at
  {{dealership_phone}}.`. A field's value fills its placeholder.
  - When a placeholder is unset or malformed, its instruction line is left out.
  - An example with an unset placeholder is left out, so no placeholder ever reaches the model.
- `hours` is the dealership hours line of the prompt.
- The output checks:
  - Phone numbers, email addresses, numbers and times in the fields count as on file, as instructions already do.
  - A reply that still contains `{{` or `}}` fails with `PLACEHOLDER_LEFT`.
  - The price, credit, trade-in and booking rules do not change. A price in a field never makes a wrong price pass.
- The vehicle facts come only from what inventory stores: trim, plus the condition and the exterior and interior colour
  from the vehicle's newest inventory record. Only values read from the source are used; inferred ones are not. Anything
  missing shows as `not on file`.
- Inventory does not store body style, drivetrain, engine, transmission or another lot's location, so the assistant
  never states them.

## Staff commands

Any staff member of the dealership's tenant can read the fields. Only a tenant admin or a platform admin can set or
clear them. Another tenant's dealership answers 404.

```sh
node ops/tools/meta-lister-admin.mjs assistant-fields show --dealership <dealership_id>
node ops/tools/meta-lister-admin.mjs assistant-fields set --dealership <dealership_id> \
  --field dealership_phone='(972) 555-0142' --field hours='Mon-Sat 9am to 7pm, Sun closed' --clear warranty_note
```

- `show` prints the stored `fields`, the `effective` fields the assistant uses (with the `dealership_name` default),
  the fixed keys and the custom-field limit.
- `set` applies every `--field` and `--clear` in one transaction.

API: `GET` and `PATCH /v1/admin/assistant-fields/<dealership_id>`, with the PATCH body `{ "set": { key: value }, "clear":
[key] }`.

Every change is audited as `ASSISTANT_FIELDS_CHANGED`, recording the dealership id, the set keys and the cleared keys.
The values are never recorded.

There is no dashboard form yet.
