/*
 * Field normalization shared by every inventory adapter. Pure functions: no I/O, no clock unless passed in.
 * Cloud-side only.
 */
export { cutText, evidenceAt, MAX_SNIPPET_LENGTH, snippetOf, wellFormed } from './evidence.js';
export type { Where } from './evidence.js';
export { isValidVin, normalizeVin, vinCheckDigit, vinCheckOf } from './vin.js';
export type { VinResult } from './vin.js';
export {
  decodeEntities,
  htmlToText,
  isPlaceholderPhoto,
  MAX_DESCRIPTION_LENGTH,
  MAX_FEATURES,
  MAX_PHOTOS,
  availabilityValueKey,
  normalizeAvailability,
  normalizeAvailabilityByValues,
  normalizeColor,
  normalizeCondition,
  normalizeDescription,
  normalizeFeatures,
  normalizeMileage,
  normalizePhotos,
  normalizePrice,
  normalizeText,
  normalizeYear,
} from './fields.js';
export type { PriceIssue, PriceResult } from './fields.js';
