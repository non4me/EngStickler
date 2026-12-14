// The configuration: defaults merged with the user's config file, and how the checks classify a path.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { matchesAny } from "./glob.mjs";

export const DEFAULTS = {
  // The code of the user's language, the name of a folder under languages/. No language is assumed.
  language: null,
  // Files that give the user's renderings of terms in markdown tables. Each chunk carries the rows of the terms it uses.
  terms: [],
  project: {
    include: ["**/*.md", "**/*.mdx", "specs/**/*.json", ".ai_docs/**/*.json", "**/*.{ts,tsx,js,mjs,cjs,py}"],
    // .superpowers/ contains the plans and reports that the superpowers skill's subagents write for one another.
    exclude: ["**/node_modules/**", "**/.git/**", "**/dist/**", "**/build/**", "**/coverage/**", "**/*.min.js", "**/package-lock.json", "**/.superpowers/**"],
    articles: ["**/articles/**"],
    // Folders git ignores whose files are still in scope: the agent's working notes.
    ignoredInScope: [".ai_docs"],
  },
  user: {
    include: ["CLAUDE.md", "skills/**/*.md", "agents/**/*.md", "projects/*/memory/**/*.md", ".ai_docs/**/*.md"],
    exclude: ["skills/.trash/**", "**/node_modules/**", "**/.git/**"],
  },
  // Folders whose files are never checked, written as absolute paths or as paths that start with ~/. The setting is meant
  // for files outside any project, such as agents' scratch scripts, which the exclude globs cannot match.
  skipDirs: [],
  // The documents whose English is read when the agent commits, as globs relative to the root of the repository.
  // Besides the files that match `include`, lib/discover.mjs finds the instruction files and the documents that they
  // mention. A file that matches `exclude` is never one of these documents.
  docs: {
    include: ["**/*.md", "**/*.mdx", "specs/**/*.json"],
    exclude: [
      "**/.ai_docs/**",
      "**/.superpowers/**",
      "**/node_modules/**",
      "**/dist/**",
      "**/build/**",
      "**/coverage/**",
      "**/vendor/**",
      "**/fixtures/**",
      "**/__snapshots__/**",
    ],
  },
  // Settings for one repository, keyed by the path of its root. `docs.include` replaces the general list, and
  // `docs.exclude` adds to the general list.
  projects: {},
  // rereads: how many successive fixes of a passage, each made in response to the readers' findings, are sent to the readers;
  // any later fix is accepted without being read.
  // readers: how many readers run in parallel on each chunk of a project's documents.
  // otherReaders: how many readers read the documentation comments in code (/** */ blocks and docstrings), commit messages and
  // the documents of ~/.claude.
  // rereadReaders: how many readers read the passages that the agent fixed in response to the readers' findings.
  // baselineWords: when the documents of a repository with no commits contain more words than this, their text is
  // recorded as known without being read.
  // batchHours: a batch counts as abandoned when this many hours have passed since it was opened and no session has
  // marked it as read.
  limits: {
    sentenceWords: 25,
    chunkWords: 2500,
    warnings: 20,
    rereads: 1,
    maxFiles: 20000,
    readers: 2,
    otherReaders: 1,
    rereadReaders: 1,
    baselineWords: 5000,
    batchHours: 2,
  },
};

export const homeDir = (env = process.env) => env.ENGSTICKLER_USER_HOME || os.homedir();
export const claudeDir = (env = process.env) => path.join(homeDir(env), ".claude");
export const stateDir = (env = process.env) => env.ENGSTICKLER_HOME || path.join(claudeDir(env), "engstickler");

export const expandHome = (p, env = process.env) => (p.startsWith("~/") ? path.join(homeDir(env), p.slice(2)) : p);

const merge = (base, over) => {
  if (Array.isArray(base) || typeof base !== "object" || base === null) return over ?? base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over ?? {})) out[k] = merge(base[k], v);
  return out;
};

export function loadConfig(env = process.env) {
  let user = {};
  try {
    user = JSON.parse(fs.readFileSync(path.join(stateDir(env), "config.json"), "utf8"));
  } catch {
    // No config file: the defaults apply.
  }
  return merge(DEFAULTS, user);
}

const norm = (p) => path.resolve(p).replace(/\\/g, "/");
const sameRoot = (a, b) => norm(a).toLowerCase().replace(/\/$/, "") === norm(b).toLowerCase().replace(/\/$/, "");

/** The document globs that apply in the repository at `root`: the general globs combined with the repository's own settings. */
export function docsConfig(cfg, root) {
  const own = Object.entries(cfg.projects ?? {}).find(([r]) => sameRoot(expandHome(r), root))?.[1]?.docs ?? {};
  return {
    include: own.include ?? cfg.docs.include,
    exclude: [...cfg.docs.exclude, ...(own.exclude ?? [])],
  };
}
const inside = (p, dir) => {
  const a = norm(p).toLowerCase();
  const b = norm(dir).toLowerCase().replace(/\/$/, "");
  return a === b || a.startsWith(b + "/");
};

/** The root that the configured globs are relative to for a file: ~/.claude, its git work tree, the cwd, or its directory. */
export function rootOf(absPath, { cwd, env = process.env } = {}) {
  const claude = claudeDir(env);
  if (inside(absPath, claude)) return { root: claude, user: true };
  const dir = path.dirname(absPath);
  if (fs.existsSync(dir)) {
    const r = spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) return { root: path.resolve(r.stdout.trim()), user: false };
  }
  if (cwd && inside(absPath, cwd)) return { root: path.resolve(cwd), user: false };
  return { root: dir, user: false };
}

const kindOf = (rel) => {
  if (/\.(md|mdx)$/i.test(rel)) return "markdown";
  if (/\.json$/i.test(rel)) return "json";
  if (/\.(ts|tsx|js|mjs|cjs|py)$/i.test(rel)) return "code";
  return null;
};

/** How the checks classify a path, or null if it is out of scope. */
export function classify(absPath, cfg, { cwd, env = process.env, root } = {}) {
  if ((cfg.skipDirs ?? []).some((d) => inside(absPath, expandHome(d, env)))) return null;
  const r = root ? { root, user: inside(absPath, claudeDir(env)) } : rootOf(absPath, { cwd, env });
  const rel = path.relative(r.root, absPath).replace(/\\/g, "/");
  if (rel.startsWith("..")) return null;
  const kind = kindOf(rel);
  if (!kind) return null;
  if (r.user) {
    if (!matchesAny(rel, cfg.user.include) || matchesAny(rel, cfg.user.exclude ?? [])) return null;
    return { root: r.root, rel, kind, article: false };
  }
  if (!matchesAny(rel, cfg.project.include) || matchesAny(rel, cfg.project.exclude)) return null;
  return { root: r.root, rel, kind, article: matchesAny(rel, cfg.project.articles) };
}
