// Loads and validates a target repo's .factory/factory.yml, filling defaults.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { validate } from "./schema.mjs";

const schema = JSON.parse(readFileSync(fileURLToPath(new URL("../../schemas/factory.schema.json", import.meta.url)), "utf8"));

export function loadConfig(text) {
  const raw = YAML.parse(text);
  const res = validate(schema, raw);
  if (!res.ok) throw new Error(`.factory/factory.yml is invalid:\n${res.errors.join("\n")}`);
  return {
    ...raw,
    paths: { protected: [], ...raw.paths },
    sizing: { max_size: "M", max_files_changed: 12, ...raw.sizing },
    build: { engine: "bmad", ...raw.build },
    limits: { feature_budget_usd: 15, build_max_turns: 80, ...raw.limits },
  };
}
