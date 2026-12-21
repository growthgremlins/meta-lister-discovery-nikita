import { missing, observed, type Field } from '../model.js';
import { evidenceAt, type Where } from './evidence.js';

/*
 * VIN rules: trimmed and upper-cased, 17 characters from A-Z and 0-9 without I, O and Q (ISO 3779), and the North
 * American check digit in position 9 (49 CFR 565.15). A VIN that breaks any rule is kept as evidence (snippet and rule)
 * but its value is null, so nothing downstream can use it as an identity.
 */

const TRANSLITERATION: Record<string, number> = {
  A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8,
  J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9,
  S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9,
};
const WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];

/** The check digit a 17-character VIN must carry in position 9 ('0'-'9' or 'X'), or null when it is not well formed. */
export function vinCheckDigit(vin: string): string | null {
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) return null;
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const c = vin[i]!;
    sum += (c >= '0' && c <= '9' ? Number(c) : TRANSLITERATION[c]!) * WEIGHTS[i]!;
  }
  const r = sum % 11;
  return r === 10 ? 'X' : String(r);
}

export interface VinResult {
  /** The VIN, or null with the observed text in evidence.snippet and the broken rule in evidence.rule. */
  field: Field<string>;
  /** true or false when the VIN is well formed and the check digit could be computed; null otherwise. */
  checkDigitValid: boolean | null;
  issue: 'MISSING_VIN' | 'INVALID_VIN' | null;
}

export function normalizeVin(raw: unknown, where: Where): VinResult {
  const text = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (text === '') return { field: missing(evidenceAt(where)), checkDigitValid: null, issue: 'MISSING_VIN' };
  const invalid = (rule: string, checkDigitValid: boolean | null = null): VinResult => ({
    field: missing(evidenceAt(where, text, `INVALID_VIN: ${rule}`)),
    checkDigitValid,
    issue: 'INVALID_VIN',
  });
  if (!/^[A-Z0-9]+$/.test(text)) return invalid('contains a character other than A-Z and 0-9');
  if (text.length !== 17) return invalid(`${text.length} characters, a VIN has 17`);
  if (/[IOQ]/.test(text)) return invalid('contains I, O or Q');
  const expected = vinCheckDigit(text)!;
  if (text[8] !== expected) return invalid(`check digit is ${text[8]}, expected ${expected}`, false);
  return { field: observed(text, evidenceAt(where, text)), checkDigitValid: true, issue: null };
}

/** True for a VIN that passes every rule above. Only such a VIN may serve as a record's identity. */
export function isValidVin(vin: string): boolean {
  return vinCheckDigit(vin) === vin[8];
}

/**
 * The check result for a VIN field already on a record, so sync can read MISSING_VIN or INVALID_VIN (and a wrong check
 * digit) back from it: the field keeps the value, or the observed text as its snippet, and the rule starts with the code.
 */
export function vinCheckOf(field: Field<string>): Pick<VinResult, 'checkDigitValid' | 'issue'> {
  const text = field.value ?? field.evidence?.snippet;
  if (text === undefined) return { checkDigitValid: null, issue: 'MISSING_VIN' };
  const { checkDigitValid, issue } = normalizeVin(text, {});
  return { checkDigitValid, issue };
}
