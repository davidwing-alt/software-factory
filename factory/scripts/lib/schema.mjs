// JSON Schema validation for agent outputs and config. Invalid output fails the stage: the workflow never parses free text.
import Ajv from "ajv";

const ajv = new Ajv({ allErrors: true, strict: false });
const cache = new Map();

export function validate(schema, data) {
  const key = JSON.stringify(schema);
  if (!cache.has(key)) cache.set(key, ajv.compile(schema));
  const fn = cache.get(key);
  const ok = fn(data);
  return { ok, errors: ok ? [] : fn.errors.map(e => `${e.instancePath || "(root)"} ${e.message}`) };
}
