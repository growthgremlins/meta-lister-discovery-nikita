import { randomBytes } from 'node:crypto';

/** Time-ordered, path-safe id such as `job_0mhw3k2p1c9f...`. */
export function newId(prefix: string): string {
  const time = Date.now().toString(36).padStart(9, '0');
  return `${prefix}_${time}${randomBytes(8).toString('hex')}`;
}

/** Ids we accept from outside before using them in file paths or keys. */
export function isSafeId(value: string): boolean {
  return /^[a-z0-9]+_[a-z0-9]+$/.test(value) && value.length <= 64;
}
