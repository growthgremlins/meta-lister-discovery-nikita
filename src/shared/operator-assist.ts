// The operator's AI fallback (owner decision D60): what the box sends the cloud when a scripted step on Facebook's
// create form cannot find the control it expects, and what the cloud answers. Shared by the worker and the cloud.
//
// The box never holds a model key. It sends a picture of the form and a numbered list of the form's controls; the cloud
// asks the model and answers ONE small action that names a control by its number. The box, not the model, decides
// whether that action is allowed (src/worker/adapters/operator_assist.ts): the model never sees or sends free text to
// type, never names Publish, and is never asked on a sign-in, checkpoint or CAPTCHA page (D24).
import { z } from 'zod';

/** The steps the fallback may be asked to finish. One for now: the listing's Location field. */
export const ASSIST_GOALS = ['SET_LOCATION'] as const;
export type AssistGoal = (typeof ASSIST_GOALS)[number];

/** At most this many model answers for one goal on one form. */
export const ASSIST_MAX_STEPS = 8;
export const ASSIST_MAX_ELEMENTS = 120;
/** A JPEG of the form, base64. 1.5 MB of base64 is about 1.1 MB of picture. */
export const ASSIST_MAX_SCREENSHOT_BASE64 = 1_500_000;
export const ASSIST_ROUTE = '/v1/device/operator-assist';
/** The request body limit of the route: the picture plus the element list. */
export const ASSIST_MAX_BODY_BYTES = 2_000_000;

const short = (max: number) => z.string().max(max);

/** One visible control of the form, as the box read it. `i` is the number the model answers with. */
export const AssistElementSchema = z.object({
  i: z.number().int().min(0).max(ASSIST_MAX_ELEMENTS),
  tag: short(20),
  role: short(40),
  /** aria-label, or the text of the control's <label>. */
  label: short(120),
  /** The control's own visible text (first 120 characters). */
  text: short(120),
  /** An input's current value. */
  value: short(120),
  x: z.number().int(),
  y: z.number().int(),
  w: z.number().int(),
  h: z.number().int(),
});
export type AssistElement = z.infer<typeof AssistElementSchema>;

export const ASSIST_ACTIONS = ['click', 'type_city', 'clear', 'press_enter', 'press_arrow_down', 'done', 'give_up'] as const;
export type AssistActionKind = (typeof ASSIST_ACTIONS)[number];

/** One answer. `element` is required for click, type_city, clear and done (done: the control that now shows the city). */
export const AssistActionSchema = z.object({
  action: z.enum(ASSIST_ACTIONS),
  element: z.number().int().min(0).max(ASSIST_MAX_ELEMENTS).optional(),
  /** type_city only: how much of the city to type: the whole label, or only the part before the first comma. */
  part: z.enum(['full', 'before_comma']).optional(),
  reason: short(300).optional(),
});
export type AssistAction = z.infer<typeof AssistActionSchema>;

export const AssistRequestSchema = z.object({
  account_id: short(64).min(1),
  goal: z.enum(ASSIST_GOALS),
  /** SET_LOCATION: the city the listing must show, exactly as the dealership saved it. */
  city: short(80).min(1),
  /** 1 for the first question about this form, then 2, 3 … (at most ASSIST_MAX_STEPS). */
  step: z.number().int().min(1).max(ASSIST_MAX_STEPS),
  elements: z.array(AssistElementSchema).min(1).max(ASSIST_MAX_ELEMENTS),
  screenshot_jpeg_base64: z.string().min(1).max(ASSIST_MAX_SCREENSHOT_BASE64).regex(/^[A-Za-z0-9+/]+=*$/),
  /** What the box already did on this form at the model's word, oldest first, with what happened. */
  history: z.array(z.object({ action: AssistActionSchema, outcome: short(200) })).max(ASSIST_MAX_STEPS),
});
export type AssistRequest = z.infer<typeof AssistRequestSchema>;

export const AssistResponseSchema = z.object({ action: AssistActionSchema });
export type AssistResponse = z.infer<typeof AssistResponseSchema>;
