// The significant documents of a project: the files whose English EngStickler reads when the agent commits.
//
// The list is recomputed at each check from three sources, so that it suits any project without a hand-maintained list:
// 1. the files that git tracks or would track and that match `docs.include`;
// 2. the instruction files at the places where Claude Code reads them, whether or not git ignores them, and the
//    files that these instruction files import with `@path`;
// 3. the Markdown files of the project that an instruction file mentions by a relative path.
// The instruction files whose mentions are taken into account are the project's own, the user's own in ~/.claude, and
// those of the installed plugins. No source includes a path outside the project, a path under .git, or a path that `docs.exclude` matches.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { claudeDir, stateDir, docsConfig } from "./config.mjs";
import { walk, matchesAny } from "./glob.mjs";
import { readJson, updateJson } from "./store.mjs";

const toSlash = (p) => p.replace(/\\/g, "/");
const isMarkdown = (rel) => /\.mdx?$/i.test(rel);

// The instruction files of a project, relative to its root. Claude Code loads the files in `INSTRUCTION_FILES` into
// every session. The globs in `INSTRUCTION_GLOBS` match the skills, subagents and commands that Claude Code makes available.
export const INSTRUCTION_FILES = ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".claude/CLAUDE.md"];
export const INSTRUCTION_GLOBS = [".claude/skills/**/*.md", ".claude/agents/**/*.md", ".claude/commands/**/*.md"];
// The user's own instruction files, relative to ~/.claude, and those of the installed plugins, relative to ~/.claude/plugins.
const USER_GLOBS = ["CLAUDE.md", "skills/**/*.md", "agents/**/*.md", "commands/**/*.md"];
const PLUGIN_GLOBS = ["**/skills/**/*.md", "**/agents/**/*.md", "**/commands/**/*.md"];
const NEVER = ["**/node_modules/**", "**/.git/**", "skills/.trash/**"];

// A path that an instruction file mentions: at least one folder and a Markdown file name, enclosed in backticks, parentheses or brackets.
const MENTION = /[`(\[]((?:\.\/)?[\w.-]+(?:\/[\w.-]+)+\.mdx?)[`)\]]/g;
// An import: an @ at the start of a line or after a space, then a path to a file.
const IMPORT = /(?:^|\s)@((?:\.{1,2}\/)?[\w.-]+(?:\/[\w.-]+)*\.mdx?)\b/gm;

export const mentionsIn = (text) => [...new Set([...text.matchAll(MENTION)].map((m) => m[1].replace(/^\.\//, "")))];
export const importsIn = (text) => [...new Set([...text.matchAll(IMPORT)].map((m) => m[1]))];

const cacheFile = (env) => path.join(stateDir(env), "mentions.json");

/**
 * The paths that each instruction file mentions, keyed by the file's absolute path. A file whose size and modification
 * time match its cache entry is not read again. The cache is shared by every project and every session.
 */
function mentionsOf(files, env) {
  const cache = readJson(cacheFile(env), {});
  const out = new Map();
  const fresh = {};
  for (const f of files) {
    let st;
    try {
      st = fs.statSync(f);
    } catch {
      continue;
    }
    const k = toSlash(f);
    const hit = cache[k];
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) {
      out.set(f, hit.mentions);
      continue;
    }
    let text = "";
    try {
      text = fs.readFileSync(f, "utf8");
    } catch {
      // A file that cannot be read mentions nothing.
    }
    const mentions = mentionsIn(text);
    fresh[k] = { size: st.size, mtimeMs: st.mtimeMs, mentions };
    out.set(f, mentions);
  }
  if (Object.keys(fresh).length) updateJson(cacheFile(env), {}, (c) => Object.assign(c, fresh));
  return out;
}

/** The files that git tracks, and the untracked files that it does not ignore, relative to the root. */
export function gitFiles(root) {
  const r = spawnSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
  return r.status === 0 ? r.stdout.split("\0").filter(Boolean) : [];
}

/**
 * The significant documents of the project at `root`: a map from each document's path relative to the root to the
 * sources that make it significant. A source is "git", "instruction", "import:<file>" or "mention:<file>", where
 * <file> is the instruction file that imports or mentions the document. When <file> is in the user's ~/.claude
 * folder, including a plugin installed there, its path starts with ~/.claude/.
 */
export function significantDocuments(root, cfg, env = process.env) {
  const docs = docsConfig(cfg, root);
  const out = new Map();
  const inside = (rel) => rel && !rel.startsWith("../") && !path.isAbsolute(rel) && !/^\.git(\/|$)/.test(rel) && !matchesAny(rel, docs.exclude);
  const add = (rel, source) => {
    if (!out.has(rel)) out.set(rel, new Set());
    out.get(rel).add(source);
  };
  const exists = (rel) => {
    try {
      return fs.statSync(path.join(root, rel)).isFile();
    } catch {
      return false;
    }
  };

  for (const rel of gitFiles(root)) if (matchesAny(rel, docs.include) && inside(rel)) add(rel, "git");

  const instructions = [
    ...INSTRUCTION_FILES.filter(exists),
    ...walk(root, INSTRUCTION_GLOBS, NEVER).map((p) => toSlash(path.relative(root, p))),
  ].filter(inside);
  for (const rel of instructions) add(rel, "instruction");

  for (const rel of instructions) {
    let text = "";
    try {
      text = fs.readFileSync(path.join(root, rel), "utf8");
    } catch {
      continue;
    }
    for (const imp of importsIn(text)) {
      const target = toSlash(path.relative(root, path.resolve(root, path.dirname(rel), imp)));
      if (isMarkdown(target) && inside(target) && exists(target)) add(target, `import:${rel}`);
    }
  }

  const home = claudeDir(env);
  const label = (f) => {
    const r = toSlash(path.relative(root, f));
    return r.startsWith("../") || path.isAbsolute(r) ? `~/.claude/${toSlash(path.relative(home, f))}` : r;
  };
  const sources = [
    ...instructions.map((rel) => path.join(root, rel)),
    ...walk(home, USER_GLOBS, NEVER),
    ...walk(path.join(home, "plugins"), PLUGIN_GLOBS, NEVER),
  ];
  for (const [file, mentions] of mentionsOf([...new Set(sources)], env)) {
    for (const m of mentions) {
      const rel = toSlash(path.normalize(m));
      if (isMarkdown(rel) && inside(rel) && exists(rel)) add(rel, `mention:${label(file)}`);
    }
  }

  // A document must resolve to a file inside the project. A cloned repository can contain a symbolic link to a file
  // elsewhere on the machine, and that file's text would otherwise go to the readers.
  const realRoot = fs.realpathSync(root);
  for (const rel of [...out.keys()]) {
    let real = null;
    try {
      real = fs.realpathSync(path.join(root, rel));
    } catch {
      // A path that leads to no file, such as a broken link, is left out.
    }
    const r = real && path.relative(realRoot, real);
    if (!r || r === ".." || r.startsWith(`..${path.sep}`) || path.isAbsolute(r) || !fs.statSync(real).isFile()) out.delete(rel);
  }
  return out;
}
