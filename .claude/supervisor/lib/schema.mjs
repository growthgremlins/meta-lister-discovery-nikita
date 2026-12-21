// A small JSON Schema subset validator (type, enum, required, properties, items) for the role outputs. The same
// schema files go to `claude --json-schema`; the supervisor validates again because the fallback (a fenced json block)
// is not validated by the CLI.
import { readFileSync } from 'node:fs';

const cache = new Map();
export function loadSchema(role) {
  if (!cache.has(role)) {
    const text = readFileSync(new URL(`../schemas/${role}.json`, import.meta.url), 'utf8');
    cache.set(role, { text: JSON.stringify(JSON.parse(text)), schema: JSON.parse(text) });
  }
  return cache.get(role);
}

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);

export function validate(schema, value, at = '$') {
  const errors = [];
  if (schema.type) {
    const t = typeOf(value);
    const ok = schema.type === t || (schema.type === 'number' && t === 'integer');
    if (!ok) return [`${at}: expected ${schema.type}, got ${t}`];
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${at}: ${JSON.stringify(value)} is not one of ${schema.enum.join(', ')}`);
  if (schema.type === 'object') {
    for (const k of schema.required ?? []) if (!(k in value)) errors.push(`${at}.${k}: required`);
    for (const [k, sub] of Object.entries(schema.properties ?? {})) {
      if (k in value && value[k] !== undefined) errors.push(...validate(sub, value[k], `${at}.${k}`));
    }
  }
  if (schema.type === 'array' && schema.items) value.forEach((v, i) => errors.push(...validate(schema.items, v, `${at}[${i}]`)));
  return errors;
}
