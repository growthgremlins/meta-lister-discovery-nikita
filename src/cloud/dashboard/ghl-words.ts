/*
 * Plain words for the GHL status pages (task ghl-4-dashboard). Change wording here only; callers escape the result.
 * A code with no entry is shown as it is (escaped), so a new state never disappears from the page.
 */

/** The verdict of the last "check the connection" (ConnectionState of ghl/verify.ts). */
export const CONNECTION_WORDS: Readonly<Record<string, string>> = {
  OK: 'Connected: GHL answered for this location',
  NO_CREDENTIAL: 'No API token is saved for this location',
  CREDENTIAL_INVALID: 'The saved API token no longer works',
  AUTH_FAILED: 'GHL refused the API token',
  FORBIDDEN: 'GHL refused access to this location',
  WRONG_LOCATION: 'The token opens a different GHL location',
  RATE_LIMITED: 'GHL asked us to slow down; check again in a few minutes',
  UNREACHABLE: 'GHL could not be reached',
  ERROR: 'GHL answered with an error',
};

export const CONNECTION_TONE: Readonly<Record<string, 'good' | 'warn' | 'bad'>> = {
  OK: 'good',
  RATE_LIMITED: 'warn',
  UNREACHABLE: 'warn',
};

export const NOT_CHECKED = 'Not checked yet';

export const ENVIRONMENT_WORDS: Readonly<Record<string, string>> = {
  sandbox: 'Sandbox: a GHL test location',
  production: 'Production: a real GHL location (made-up test records only)',
};

export const WRITE_MODE_WORDS: Readonly<Record<string, string>> = {
  OFF: 'Off: nothing is written to GHL',
  SYNTHETIC_ONLY: 'Made-up test records only',
  TESTMARKET: 'Testmarket leads are written to GHL',
};

export const LINK_STATE_WORDS: Readonly<Record<string, string>> = {
  ACTIVE: 'Active',
  PAUSED: 'Paused: nothing is sent to GHL until it is resumed',
  DISABLED: 'Disabled',
};

export const CREDENTIAL_STATE_WORDS: Readonly<Record<string, string>> = {
  ACTIVE: 'In use',
  ROTATING: 'Being saved',
  INVALID: 'No longer works: save a new token',
  REVOKED: 'Replaced',
};

/** The checklist of what a link needs before leads and bookings can go to GHL. */
export const REQUIRED_LINK = 'A GHL location linked to this dealership';
export const REQUIRED_TOKEN = 'An API token GHL accepts';
export const REQUIRED_CONFIG_WORDS: Readonly<Record<string, string>> = {
  pipeline_id: 'Pipeline',
  stage_new_lead_id: 'New lead stage',
  lead_ref_custom_field_id: 'Lead reference field',
  calendar_id: 'Calendar',
};

/** Findings of the last check (MissingCode of ghl/verify.ts) that the configuration checklist does not already show. */
export const CHECK_FINDING_WORDS: Readonly<Record<string, string>> = {
  NO_CREDENTIAL: 'No API token is saved',
  CREDENTIAL_INVALID: 'GHL did not accept the saved API token',
  NOT_CONNECTED: 'GHL could not be asked',
  PIPELINE_NOT_FOUND: 'The mapped pipeline does not exist in GHL',
  STAGE_NOT_FOUND: 'A mapped stage is not in the mapped pipeline',
  CALENDAR_NOT_FOUND: 'The mapped calendar does not exist in GHL',
  LEAD_REF_FIELD_NOT_FOUND: 'The lead reference field does not exist in GHL',
  TIMEZONE_MISMATCH: 'The GHL location and the dealership use different timezones',
  READ_FAILED: 'Part of the GHL setup could not be read',
};

/** ghl_lead_sync.status, lower case as getGhlStatus reports it. */
export const LEAD_SYNC_WORDS: Readonly<Record<string, string>> = {
  not_requested: 'Not requested',
  queued: 'Waiting to be sent',
  in_progress: 'Being sent',
  synced: 'In GHL',
  needs_contact_info: 'Needs a phone number or email',
  needs_configuration: 'Needs the GHL configuration finished',
  unknown: 'Outcome unknown: being checked',
  failed: 'Failed',
  staff_owned: 'Taken over by staff in GHL',
};

export const BOOKING_WORDS: Readonly<Record<string, string>> = {
  REQUESTED: 'Requested',
  BOOKING: 'Being booked',
  BOOKED: 'Booked and confirmed in GHL',
  SLOT_TAKEN: 'The time was already taken',
  FAILED: 'Failed',
  UNKNOWN: 'Outcome unknown: being checked',
  CANCELLED: 'Cancelled',
  CLOSED: 'Past appointment',
};

/** GHL's appointmentStatus as last read (ghl_appointments.verified_status). Unknown values are shown verbatim. */
export const OUTCOME_WORDS: Readonly<Record<string, string>> = {
  new: 'Booked; GHL has no outcome yet',
  confirmed: 'Confirmed; GHL has no outcome yet',
  showed: 'The buyer came',
  noshow: 'The buyer did not come',
  cancelled: 'Cancelled in GHL',
  invalid: 'Marked invalid in GHL',
  deleted: 'Deleted in GHL',
};

export const OP_KIND_WORDS: Readonly<Record<string, string>> = {
  CONTACT_CREATE: 'Create contact',
  CONTACT_FILL: 'Fill in contact details',
  CONTACT_TAG: 'Tag contact',
  CONTACT_NOTE: 'Add note to contact',
  OPPORTUNITY_CREATE: 'Create opportunity',
  OPPORTUNITY_STAGE: 'Move opportunity to a stage',
  APPOINTMENT_CREATE: 'Book appointment',
  APPOINTMENT_CANCEL: 'Cancel appointment',
  SALESPERSON_NOTIFY: 'Text the salesperson about a booked visit',
};

export const OP_STATE_WORDS: Readonly<Record<string, string>> = {
  UNKNOWN: 'We do not know whether GHL applied it. It is being checked and is never sent again blindly.',
  DIVERGED: 'GHL now shows something different from what we wrote, for example after a change by staff in GHL.',
  REJECTED: 'GHL refused it, so it was not applied.',
};

/** Where to look in GHL, by the first word of the operation kind. */
export const OP_CHECK_WORDS: Readonly<Record<string, string>> = {
  CONTACT: 'Contacts: search for the buyer and check that there is exactly one contact.',
  OPPORTUNITY: 'Opportunities: find the lead in the mapped pipeline and check its stage.',
  APPOINTMENT: 'Calendars: open the mapped calendar at that time and check the appointment.',
  SALESPERSON: 'Conversations: open the salesperson\'s Dreidas Staff contact and check whether the text arrived.',
};

export const ATTENTION_WORDS: Readonly<Record<string, { what: string; check: string }>> = {
  GHL_AUTH_REQUIRED: { what: 'The API token no longer works', check: 'Settings, Private Integrations: create a new token and save it here.' },
  GHL_SCOPE_MISSING: { what: 'The API token lacks a permission', check: 'Settings, Private Integrations: give the token every read scope, then save it again.' },
  GHL_TIMEZONE_MISMATCH: { what: 'GHL and the dealership use different timezones', check: 'Settings, Business Profile: the location timezone.' },
  GHL_CONFIG_MISSING: { what: 'The GHL configuration is not finished', check: 'The checklist above, then check the connection again.' },
  GHL_ROUTE_INVALID: {
    what: "A salesperson's calendar cannot be used",
    check: 'Calendars: the salesperson must be on that calendar, the calendar active and in the location timezone. Then check the connection again.',
  },
  GHL_RATE_DAILY_EXHAUSTED: { what: 'The daily GHL request limit is used up', check: 'Nothing: sending starts again tomorrow.' },
  GHL_OP_UNKNOWN: { what: 'An operation has an unknown outcome', check: 'The operation below: look in GHL whether it happened.' },
  GHL_OP_REJECTED: { what: 'GHL refused an operation', check: 'The operation below, and the GHL record it names.' },
  GHL_NOT_SENT_EXHAUSTED: { what: 'An operation could not be sent after many tries', check: 'Whether GHL is reachable, then check the connection again.' },
  GHL_DIVERGED: { what: 'GHL differs from what we wrote', check: 'The contact or opportunity in GHL: was it changed by staff?' },
  GHL_STAFF_CHANGED: { what: 'Staff changed a record in GHL', check: 'The record in GHL: staff changes are kept.' },
  GHL_CONFIG_DRIFT: { what: 'The GHL setup changed', check: 'Pipelines and calendars in GHL, then check the connection again.' },
  GHL_BOOKING_UNKNOWN: { what: 'A booking has an unknown outcome', check: 'Calendars: look whether the appointment exists at that time.' },
  GHL_APPOINTMENT_CHANGED: { what: 'An appointment was changed in GHL', check: 'Calendars: the appointment and its new time or status.' },
  GHL_NOTIFY_NOT_CONFIGURED: {
    what: 'A salesperson was not texted about a booked visit: no phone or no consent is set up',
    check: 'The salesperson\'s text phone and consent, then tell them about the visit yourself.',
  },
  GHL_NOTIFY_FAILED: { what: 'The text to a salesperson about a booked visit did not arrive', check: 'Tell the salesperson about the visit, then send the text again from the Leads page.' },
  GHL_LATE_CONFIRMATION_HELD: {
    what: 'A visit was booked late and the buyer was not told automatically',
    check: 'The conversation on the lead page: confirm the visit to the buyer, then resume the conversation.',
  },
};

/** Why saving a token or checking the connection did not work. Fixed text: never the submitted token. */
export const GHL_ACTION_WORDS: Readonly<Record<string, string>> = {
  MALFORMED: 'A token is 10 to 2000 characters with no spaces. Copy it again from GHL and paste it here.',
  GHL_TOKEN_INVALID: 'GHL did not accept this token. Nothing was saved.',
  GHL_TOKEN_WRONG_LOCATION: 'This token opens a different GHL location. Nothing was saved.',
  GHL_UNAVAILABLE: 'GHL could not be asked right now. Nothing was saved; try again in a few minutes.',
  GHL_CREDENTIAL_BUSY: 'Another token for this location is being saved. Reload the page and try again.',
  GHL_LINK_NOT_ACTIVE: 'This GHL link is paused or disabled. Nothing was changed.',
  GHL_NOT_ENABLED: 'The GHL integration is not turned on for this cloud.',
  NO_LINK: 'No GHL location is linked to this dealership yet.',
  ADMIN_ONLY: 'Only an admin can save the API token.',
  ADMIN_ONLY_ROUTE: "Only an admin can change a salesperson's calendar.",
  GHL_LINK_DISABLED: 'This GHL link is disabled. Nothing was changed.',
  ROUTE_NAME: "The salesperson's name must be 1 to 120 characters. Nothing was saved.",
  ROUTE_CALENDAR: 'Choose the calendar in GHL (or paste its id: letters, digits, _ and -). Nothing was saved.',
  ROUTE_USER: 'The salesperson in GHL must be a GHL user id: letters, digits, _ and -. Nothing was saved.',
  ROUTE_MINUTES: 'Appointment length must be a whole number of minutes from 5 to 480. Nothing was saved.',
  ROUTE_PHONE: 'The mobile number needs the country code, such as +1 512 555 0100. Nothing was saved.',
  ROUTE_CONSENT: 'Agreement to booking texts needs a mobile number. Nothing was saved.',
  FAILED: 'That did not work. Nothing was saved; reload the page and try again.',
};

export const SAVED_TOKEN = 'The token was checked with GHL and saved.';
export const ROUTE_NOTICES: Readonly<Record<string, string>> = {
  saved: "The salesperson's calendar was saved. Check the connection to have GHL confirm it.",
  off: "The salesperson's calendar was turned off. Real buyers of that account are not booked until it is on again.",
  on: "The salesperson's calendar was turned on again.",
};

/** Why the last connection check could not use a salesperson's calendar (verifyLink route problems, #362). */
export const ROUTE_PROBLEM_WORDS: Readonly<Record<string, string>> = {
  NO_GHL_USER: 'No salesperson in GHL is chosen',
  CALENDAR_NOT_FOUND: 'GHL has no such calendar',
  CALENDAR_INACTIVE: 'The calendar is turned off in GHL',
  CALENDAR_TIMEZONE_MISMATCH: 'The calendar is in another timezone than the location',
  USER_NOT_IN_LOCATION: 'The salesperson is not a user of this GHL location',
  USER_NOT_TEAM_MEMBER: 'The salesperson is not on this calendar in GHL',
  NOT_CHECKED: 'GHL could not be asked',
};
export const CHECKED_NOW = 'The connection was checked just now.';
