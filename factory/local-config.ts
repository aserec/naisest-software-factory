import { existsSync, readFileSync } from "node:fs";
import { parse } from "yaml";

// seams.yml and router.yml are shared through git. A person can change them for their own machine with seams.local.yml and
// router.local.yml next to them, which git ignores: a map there is merged key by key into the shared one, any other value
// replaces it. Tests read the shared files only, so a person's local files cannot change a test's result.
// Light on purpose (no adapters), so the dashboard can import it too.
export const localPath = (path: string): string | undefined => (process.env.VITEST ? undefined : path.replace(/\.yml$/, ".local.yml"));

export function readConfig(path: string, local = localPath(path)): unknown {
  const shared: unknown = parse(readFileSync(path, "utf8"));
  return local && existsSync(local) ? merge(shared, parse(readFileSync(local, "utf8"))) : shared;
}

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function merge(shared: unknown, local: unknown): unknown {
  if (local === null || local === undefined) return shared; // an empty local file
  if (!isMap(shared) || !isMap(local)) return local;
  const out = { ...shared };
  for (const [k, v] of Object.entries(local)) out[k] = Object.hasOwn(shared, k) ? merge(shared[k], v) : v;
  return out;
}
