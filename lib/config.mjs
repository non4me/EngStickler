// The configuration: the defaults merged with the user's config file, and the document globs of a repository.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULTS = {
  // The code of the user's language, the name of a folder under languages/. No language is assumed.
  language: null,
  // Files that give the user's renderings of terms in markdown tables. Each chunk carries the rows of the terms it uses.
  terms: [],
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
    // The documents written as articles, whose long sentences the instant check does not report.
    articles: ["**/articles/**"],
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
    articles: cfg.docs.articles ?? [],
  };
}
