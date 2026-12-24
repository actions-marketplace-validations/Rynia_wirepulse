/**
 * Monorepo workspace discovery helpers. Browser-safe: no Node.js built-ins.
 */

export interface WorkspacePackage {
  dir: string;
  name: string;
  description?: string;
  bin?: string | Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

type WorkspaceManifest = { workspaces?: string[] | { packages?: string[] } };

const FALLBACK_GLOBS = ["apps/*", "packages/*"];

/** Drop a `#` comment that is outside quotes and starts a line or follows whitespace. */
function stripYamlComment(line: string): string {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquote(value: string): string {
  const v = value.trim();
  const quoted = v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.endsWith(v[0]);
  return quoted ? v.slice(1, -1) : v;
}

/** Read only the top-level `packages:` list of a `pnpm-workspace.yaml`. */
export function parsePnpmWorkspaceYaml(text: string): string[] {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).map((l) => stripYamlComment(l).trimEnd());
  const start = lines.findIndex((l) => /^packages\s*:/.test(l));
  if (start < 0) return [];

  let inline = lines[start].replace(/^packages\s*:/, "").trim();
  if (inline.startsWith("[")) {
    for (let i = start + 1; !inline.includes("]") && i < lines.length; i++) inline += ` ${lines[i].trim()}`;
    const body = inline.slice(1, inline.lastIndexOf("]"));
    return (body.match(/"[^"]*"|'[^']*'|[^,]+/g) ?? []).map(unquote).filter(Boolean);
  }

  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) continue;
    const item = /^\s*-\s+(.+)$/.exec(line);
    if (item) {
      const value = unquote(item[1]);
      if (value) out.push(value);
    } else if (!/^\s/.test(line)) {
      break;
    }
  }
  return out;
}

function toSegments(value: string): string[] {
  return value
    .trim()
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "")
    .split("/");
}

/** Segment-based glob match: `*` stays within one segment, `**` spans zero or more. */
export function matchWorkspaceGlob(pattern: string, dir: string): boolean {
  const pat = toSegments(pattern);
  const segs = toSegments(dir);
  const match = (p: number, s: number): boolean => {
    if (p === pat.length) return s === segs.length;
    if (pat[p] === "**") return match(p + 1, s) || (s < segs.length && match(p, s + 1));
    if (s === segs.length) return false;
    const re = pat[p].split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*");
    return new RegExp(`^${re}$`).test(segs[s]) && match(p + 1, s + 1);
  };
  return match(0, 0);
}

function declaredGlobs(
  pkg: WorkspaceManifest | undefined,
  pnpmText: string | undefined
): { globs: string[]; source: string } {
  const pnpm = pnpmText ? parsePnpmWorkspaceYaml(pnpmText) : [];
  if (pnpm.length > 0) return { globs: pnpm, source: "pnpm workspaces" };

  const ws = pkg?.workspaces;
  const list = Array.isArray(ws) ? ws : ws?.packages;
  const globs = Array.isArray(list) ? list.filter((g): g is string => typeof g === "string") : [];
  if (globs.length > 0) return { globs, source: "package.json workspaces" };

  return { globs: [...FALLBACK_GLOBS], source: "apps/* + packages/* convention" };
}

/**
 * Workspace globs by priority: pnpm-workspace.yaml, `workspaces[]`, `workspaces.packages`,
 * then the `apps/*` + `packages/*` convention (callers require 2+ matches to treat it as a monorepo).
 */
export function resolveWorkspaceGlobs(pkg: WorkspaceManifest | undefined, pnpmText?: string): string[] {
  return declaredGlobs(pkg, pnpmText).globs;
}

/** Human-readable origin of the globs returned by `resolveWorkspaceGlobs`. */
export function describeWorkspaceSource(pkg: WorkspaceManifest | undefined, pnpmText?: string): string {
  return declaredGlobs(pkg, pnpmText).source;
}

export function discoverWorkspaceDirs(files: string[], globs: string[]): string[] {
  const include = globs.filter((g) => !g.startsWith("!"));
  const exclude = globs.filter((g) => g.startsWith("!")).map((g) => g.slice(1));
  const dirs = new Set<string>();
  for (const file of files) {
    if (!file.endsWith("/package.json")) continue;
    const dir = file.slice(0, -"/package.json".length);
    if (dir.split("/").includes("node_modules")) continue;
    if (!include.some((g) => matchWorkspaceGlob(g, dir))) continue;
    if (exclude.some((g) => matchWorkspaceGlob(g, dir))) continue;
    dirs.add(dir);
  }
  return [...dirs].sort((a, b) => a.localeCompare(b));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toWorkspacePackage(dir: string, raw: string): WorkspacePackage | undefined {
  let json: unknown;
  try {
    json = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
  if (!isRecord(json)) return undefined;

  const deps = (v: unknown) => (isRecord(v) ? (v as Record<string, string>) : undefined);
  return {
    dir,
    name: typeof json.name === "string" && json.name ? json.name : dir.slice(dir.lastIndexOf("/") + 1),
    description: typeof json.description === "string" ? json.description : undefined,
    bin: typeof json.bin === "string" || isRecord(json.bin) ? (json.bin as WorkspacePackage["bin"]) : undefined,
    dependencies: deps(json.dependencies),
    devDependencies: deps(json.devDependencies),
    peerDependencies: deps(json.peerDependencies),
  };
}

/**
 * Read up to `limit` package manifests with at most `concurrency` reads in flight.
 * `omitted` counts every directory that did not yield a package.
 */
export async function collectWorkspacePackages(
  dirs: string[],
  read: (pkgJsonPath: string) => Promise<string | undefined>,
  opts: { limit: number; concurrency: number }
): Promise<{ packages: WorkspacePackage[]; omitted: number }> {
  const selected = dirs.slice(0, opts.limit);
  const results: Array<WorkspacePackage | undefined> = new Array(selected.length);
  let next = 0;

  const worker = async (): Promise<void> => {
    while (next < selected.length) {
      const i = next++;
      try {
        const raw = await read(`${selected[i]}/package.json`);
        if (raw !== undefined) results[i] = toWorkspacePackage(selected[i], raw);
      } catch {
        // unreadable manifest: counted as omitted
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.concurrency, selected.length) }, worker));

  const packages = results.filter((p): p is WorkspacePackage => p !== undefined);
  return { packages, omitted: dirs.length - packages.length };
}
