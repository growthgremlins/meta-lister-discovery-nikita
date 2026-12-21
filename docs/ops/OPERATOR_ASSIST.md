# The operator's AI fallback (owner decision D60)

When a scripted step on Facebook's create-listing form cannot find the control it expects, the box may ask a vision
model what to do next, one small action at a time, instead of stopping the job. First use: the Location step
(`STORE_LOCATION_NOT_FOUND`). LABEL: proven on the fake Facebook and with the real model against the fake form; the first
live use on real Facebook is the proof that matters.

## How it works

1. The scripted Location step runs first, exactly as before. Only when it fails does the fallback start.
2. The box reads the form's visible controls (a numbered list: tag, role, label, text, value, position) and takes a
   picture of the tab. It sends both to the cloud: `POST /v1/device/operator-assist`.
3. The cloud checks that the asking box has a `CREATE_LISTING` in flight on that account, asks the model, and answers one
   action: `click`, `clear`, `type_city`, `press_enter`, `press_arrow_down`, `done` or `give_up`, naming a control by its
   number.
4. The box checks the action against its own rules and carries it out, then asks again with a fresh picture. At most 8
   answers per listing.
5. After `done`, the pre-publish check reads the confirmed control again; it must show the city's town.

## What the box refuses, whatever the model says

- Anything off the create-listing page, or a page that asks for a password. Sign-in pages, checkpoints and CAPTCHAs are
  never sent to the model and never worked around (D24).
- Any control other than the Location field and an entry of its list that names the city's town. Publish, Next, Post,
  Save, Close, photos and other fields are refused by name.
- Any text other than the dealership's saved city (whole, or the part before the comma). The model cannot send text.
- `done` before a suggestion was picked, or while the control does not show the town.

A refusal, an error, a model that gives up or the ninth question all end the same way: the job stops with
`STORE_LOCATION_NOT_FOUND`, nothing published. One exception (#413): when the cloud says the model call failed
(`ASSIST_FAILED`), the box waits 3 seconds and asks again, once per form. Both calls count toward the 8.

## Settings

| Where | Setting | Meaning |
|---|---|---|
| Cloud | `META_LISTER_OPERATOR_ASSIST=enabled` | Turns the route on. Off: the route answers 404 and the box stops as before. |
| Cloud | `META_LISTER_MODEL_CREDENTIAL_DIR` | The folder with the key file (already used for replies). |
| Cloud | `META_LISTER_OPERATOR_ASSIST_KEY_FILE` | Key file name in that folder. Default `operator-assist.key`. One line, the key only, mode 600. |
| Cloud | `META_LISTER_OPERATOR_ASSIST_MODEL` | Model name. Default `gpt-5.5`. |
| Box | `META_LISTER_OPERATOR_ASSIST=enabled` | The worker asks the cloud. Off: it never asks. |

The key is only on the cloud. It is read on every call and never written to a log, an audit row or an answer.

## What leaves the box, and what is kept

- To OpenAI, through the cloud: a JPEG of the create-form tab and the list of its controls, for each question.
- On the cloud: two audit rows per question (`OPERATOR_ASSIST_ASKED`, `OPERATOR_ASSIST_ANSWERED`) with the job, step,
  model, outcome and action. No picture.
- On the box: `<data dir>/evidence/operator-assist-<time>/` with `step-N.jpg`, `step-N-controls.json`,
  `step-N-answer.json` and `result.json`. Read these after every use: they show what Facebook really displayed, which is
  what a proper scripted fix needs.

## Turning it off

Remove the setting (or set `off`) on the box and restart the worker, or on the cloud and restart the cloud. Either one
is enough.
