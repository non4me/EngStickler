// The English text the agent wrote that the readers have not yet read, and the chunk files it is written to
// for them.
//
// A passage is known when it was present before the agent wrote anything in its file, or when the readers
// have read it. The existing text of a project, and of the user's own files, becomes known once, the first
// time a session starts there. After that, only the files the agent touches are looked at: the files it
// edits with the edit tools, and the files changed by a command it runs. The passages in those files that
// are not yet known are the English text for the readers to read.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { claudeDir, classify } from "./config.mjs";
import { walk, matchesAny } from "./glob.mjs";
import { passages } from "./extract.mjs";
import { termFiles, termsSection } from "./terms.mjs";
import {
  keyOf,
  knownPassages,
  addKnown,
  passageKey,
  unreadFiles,
  markUnread,
  clearUnread,
  getSession,
  newSession,
  updateSession,
  isSetUp,
  markSetUp,
  sessionDir,
} from "./store.mjs";

const read = (p) => fs.readFileSync(p, "utf8");

/** The root folder of the git work tree that contains `cwd`, or null outside a git repository. */
export function gitRoot(cwd) {
  const r = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  return r.status === 0 && r.stdout.trim() ? path.resolve(r.stdout.trim()) : null;
}
export const projectRoot = (cwd) => gitRoot(cwd) ?? path.resolve(cwd);

const inProject = (rel, cfg) => matchesAny(rel, cfg.project.include) && !matchesAny(rel, cfg.project.exclude);

// The files in scope that lie in folders git ignores but the checks cover, such as the agent's working notes.
function ignoredInScope(root, cfg, since = 0) {
  const out = [];
  for (const dir of cfg.project.ignoredInScope ?? []) {
    const abs = path.join(root, dir);
    if (!fs.existsSync(abs)) continue;
    for (const p of walk(abs, ["**/*"], cfg.project.exclude)) {
      if (!inProject(path.relative(root, p).replace(/\\/g, "/"), cfg)) continue;
      if (since && fs.statSync(p).mtimeMs < since) continue;
      out.push(p);
    }
  }
  return out;
}

/**
 * The project's files in scope: the files git tracks, the untracked files it does not ignore, and the files in
 * the ignored folders that the checks cover.
 */
function projectFiles(root, cfg) {
  const r = spawnSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
  if (r.status !== 0) return [];
  const files = r.stdout.split("\0").filter((rel) => rel && inProject(rel, cfg)).map((rel) => path.join(root, rel));
  return files.concat(ignoredInScope(root, cfg));
}

const userFiles = (cfg, env) => walk(claudeDir(env), cfg.user.include, cfg.user.exclude ?? []);

const passageKeys = (text, kind) => passages(text, kind).map((p) => passageKey(p.text));

/** The text of each file in the HEAD commit of the repository that contains the file, keyed by the path as given. */
export function headTexts(paths) {
  const repos = new Map();
  const repoOf = (dir) => {
    if (!repos.has(dir)) {
      const r = spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel", "--show-prefix"], { encoding: "utf8" });
      const [root, prefix = ""] = r.status === 0 ? r.stdout.split("\n") : [];
      repos.set(dir, root ? { root, prefix } : null);
    }
    return repos.get(dir);
  };
  const byRoot = new Map();
  for (const p of paths) {
    const repo = repoOf(path.dirname(path.resolve(p)));
    if (!repo) continue;
    if (!byRoot.has(repo.root)) byRoot.set(repo.root, []);
    byRoot.get(repo.root).push({ path: p, name: `HEAD:${repo.prefix}${path.basename(p)}` });
  }
  const out = new Map();
  for (const [root, files] of byRoot) {
    const r = spawnSync("git", ["-C", root, "cat-file", "--batch"], { input: files.map((f) => `${f.name}\n`).join(""), maxBuffer: 1 << 30 });
    const buf = r.stdout ?? Buffer.alloc(0);
    // Each answer is a line "<sha> <type> <size>" followed by the object's bytes and a newline, or a line "<name> missing".
    let at = 0;
    for (const f of files) {
      const end = buf.indexOf(10, at);
      if (end < 0) break;
      const head = buf.toString("utf8", at, end).match(/^[0-9a-f]+ (\w+) (\d+)$/);
      at = end + 1;
      if (!head) continue;
      const size = Number(head[2]);
      if (head[1] === "blob") out.set(f.path, buf.toString("utf8", at, at + size));
      at += size + 1;
    }
  }
  return out;
}

/** Adds the passages that the given files have in the HEAD commits of their repositories to the known passages. */
export function absorbHead(paths, cfg, { cwd, env = process.env } = {}) {
  const keys = [];
  for (const [p, text] of headTexts(paths)) {
    const c = classify(p, cfg, { cwd, env });
    if (c) keys.push(...passageKeys(text, c.kind));
  }
  addKnown(keys, env);
  return keys.length;
}

/** Adds the current passages of the given files to the known ones: the text they had before the agent wrote in them. */
export function absorb(paths, cfg, { cwd, env = process.env, root } = {}) {
  const keys = [];
  for (const p of paths) {
    const c = classify(p, cfg, { cwd, env, root });
    if (!c) continue;
    try {
      keys.push(...passageKeys(read(p), c.kind));
    } catch {
      // A file that cannot be read has no text to record.
    }
  }
  addKnown(keys, env);
  return keys.length;
}

/** Once per project, and once for the user's own files, makes every passage that exists in them known. */
export function ensureSetUp(cwd, cfg, env = process.env) {
  const todo = [];
  const root = cwd ? gitRoot(cwd) : null;
  if (root && !isSetUp(root, env)) todo.push({ root, files: () => projectFiles(root, cfg) });
  const claude = claudeDir(env);
  if (fs.existsSync(claude) && !isSetUp(claude, env)) todo.push({ root: claude, files: () => userFiles(cfg, env) });
  for (const { root: r, files } of todo) {
    const list = files();
    if (list.length > cfg.limits.maxFiles) {
      process.stderr.write(`EngStickler: ${list.length} files in ${r}, more than ${cfg.limits.maxFiles}; their existing text is not recorded.\n`);
    } else absorb(list, cfg, { env, root: r });
    markSetUp(r, env);
  }
  return todo.length;
}

/**
 * The files in scope whose modification time is not earlier than `since`, among what git reports as changed in
 * the project, the files in the ignored folders that the checks cover, and the user's own files.
 */
export function changedSince(since, cwd, cfg, env = process.env) {
  const out = new Map();
  const add = (p) => {
    try {
      if (fs.statSync(p).mtimeMs >= since) out.set(keyOf(p), p);
    } catch {
      // A file that has been deleted has no English text to read.
    }
  };
  const root = cwd ? gitRoot(cwd) : null;
  if (root) {
    const r = spawnSync("git", ["-C", root, "status", "--porcelain", "-z", "--untracked-files=all"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    const recs = (r.stdout ?? "").split("\0");
    for (let i = 0; i < recs.length; i++) {
      const rec = recs[i];
      if (rec.length < 4) continue;
      const rel = rec.slice(3);
      if (/^[RC]/.test(rec)) i++; // a rename or a copy is followed by its old path
      if (inProject(rel, cfg)) add(path.join(root, rel));
    }
    for (const p of ignoredInScope(root, cfg, since)) add(p);
  }
  for (const p of userFiles(cfg, env)) add(p);
  return [...out.values()];
}

export const loadSession = (id, env = process.env) => getSession(id, env) ?? newSession();

/** The files the agent touched in this session that contain passages not yet known, each with those passages. */
export function collectPending({ sessionId, cwd, cfg, env = process.env }) {
  const session = loadSession(sessionId, env);
  const candidates = new Map();
  for (const p of [...session.touched, ...(session.changed ?? [])]) candidates.set(keyOf(p), p);
  for (const { session: sid, path: p } of Object.values(unreadFiles(env))) if (sid === sessionId) candidates.set(keyOf(p), p);
  const known = knownPassages(env);
  const out = [];
  for (const p of candidates.values()) {
    const c = classify(p, cfg, { cwd, env });
    if (!c) continue;
    let text;
    try {
      text = read(p);
    } catch {
      continue;
    }
    const seen = new Set();
    const fresh = passages(text, c.kind).filter((ps) => {
      const k = passageKey(ps.text);
      if (known.has(k) || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    if (fresh.length) out.push({ path: p, root: c.root, kind: c.kind, passages: fresh });
  }
  return out;
}

const words = (s) => (s.match(/\S+/g) ?? []).length;

/**
 * Writes the passages into chunk files of at most `chunkWords` words: chunk-1.md, chunk-2.md and so on. A chunk starts with
 * the rows of the term files in `terms` whose terms occur in its passages.
 */
export function writeChunks(pending, dir, chunkWords, { terms = [] } = {}) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const chunks = [];
  let cur = null;
  const flush = () => {
    if (cur && cur.words) {
      const file = path.join(dir, `chunk-${chunks.length + 1}.md`);
      fs.writeFileSync(file, termsSection(cur.texts.join("\n\n"), terms) + cur.parts.join("\n"));
      chunks.push({ file, words: cur.words });
    }
    cur = { parts: [], texts: [], words: 0 };
  };
  flush();
  for (const f of pending) {
    for (const ps of f.passages) {
      const w = words(ps.text);
      if (cur.words && cur.words + w > chunkWords) flush();
      cur.parts.push(`### ${f.path} · ${ps.where}\n\n${ps.text}\n`);
      cur.texts.push(ps.text);
      cur.words += w;
    }
  }
  flush();
  return chunks;
}

// A batch is the English text handed to the readers at the end of one response. The readers run in the background, so several
// batches can be open at once; each batch keeps its own chunk folder until the agent marks it as read.

const wordSet = (text) => new Set(text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []);

/** How alike two passages are: the share of their distinct words they have in common, from 0 to 1. */
export function likeness(a, b) {
  const x = wordSet(a);
  const y = wordSet(b);
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

/** The keys of the passages in the session's open batches. */
export const openKeys = (session) =>
  new Set(Object.values(session.batches ?? {}).flatMap((b) => b.passages.map((p) => p.key)));

/**
 * Gives each pending passage its depth, the number of fixes that led to it. New text has depth 0. A passage that is
 * similar enough to a passage the readers have seen in the same file is treated as a fix of that passage, and its
 * depth is that passage's depth plus one. Passages already in an open batch are left out of the result.
 */
export function withDepth(pending, session, minLikeness = 0.5) {
  const open = openKeys(session);
  const seen = [...Object.values(session.batches ?? {}).flatMap((b) => b.passages), ...(session.read ?? [])];
  const out = [];
  for (const f of pending) {
    const here = seen.filter((p) => keyOf(p.path) === keyOf(f.path));
    const passages = [];
    for (const ps of f.passages) {
      const key = passageKey(ps.text);
      if (open.has(key)) continue;
      let depth = 0;
      let best = minLikeness;
      for (const p of here) {
        const l = likeness(ps.text, p.text);
        if (l >= best) {
          best = l;
          depth = p.depth + 1;
        }
      }
      passages.push({ ...ps, key, depth });
    }
    if (passages.length) out.push({ ...f, passages });
  }
  return out;
}

/** Records the pending passages as a new open batch of the session, and marks their files as unread. Returns its number. */
export function openBatch(sessionId, pending, dir, env = process.env) {
  let n = 0;
  updateSession(
    sessionId,
    (session) => {
      n = session.nextBatch ?? 1;
      session.nextBatch = n + 1;
      session.batches ??= {};
      session.batches[n] = {
        dir: path.join(dir, `b${n}`),
        passages: pending.flatMap((f) => f.passages.map((ps) => ({ path: f.path, key: ps.key, text: ps.text, depth: ps.depth }))),
      };
    },
    env,
  );
  markUnread(pending.map((f) => f.path), sessionId, env);
  return n;
}

/**
 * Opens a batch of the English text the agent has written since the last batch, and writes the batch's chunks. A fix made to an earlier fix is accepted
 * without being sent to the readers. The stop hook opens a batch at the end of a response, and the agent opens one with the command
 * `open` before its last message in a response in which a hook told it that it had written English. Opening a batch clears the session's
 * flag for that note.
 * Returns the batch's number and its chunks, or null when nothing is to be read.
 */
export function prepareBatch({ sessionId, cwd, cfg, env = process.env }) {
  const pending = withDepth(collectPending({ sessionId, cwd, cfg, env }), loadSession(sessionId, env));
  const part = (keep) => pending.map((f) => ({ ...f, passages: f.passages.filter((p) => keep(p.depth)) })).filter((f) => f.passages.length);
  acceptPending(part((d) => d > cfg.limits.rereads), env);
  const toRead = part((d) => d <= cfg.limits.rereads);
  updateSession(sessionId, (x) => Object.assign(x, { touched: [], changed: [], owed: false }), env);
  if (!toRead.length) return null;
  const dir = path.join(sessionDir(sessionId, env), "chunks");
  const n = openBatch(sessionId, toRead, dir, env);
  const chunks = writeChunks(toRead, path.join(dir, `b${n}`), cfg.limits.chunkWords, { terms: termFiles(cfg, env) });
  return { n, chunks };
}

/**
 * The lines that tell the agent which readers to run on the given chunks and what to give them. `readers` is the number
 * of readers that run in parallel on each chunk.
 */
export function readerLines({ chunks }, { root, language, readers = 1 }) {
  const n = Math.max(1, Math.floor(Number(readers)) || 1);
  const who = n > 1 ? `${n} engstickler:reader agents in parallel` : "engstickler:reader";
  return [
    `Run ${who} on each of:\n${chunks.map((c) => `- ${c.file} (${c.words} words)`).join("\n")}`,
    `Give each reader: the project root ${root}, the chunk file's path, and the language to translate into (${language}).`,
  ];
}

/** Accepts pending passages without the readers reading them. It is used for a fix of a fix, which the readers do not read. */
export function acceptPending(pending, env = process.env) {
  addKnown(pending.flatMap((f) => f.passages.map((ps) => passageKey(ps.text))), env);
}

/**
 * Records the passages of the given batches, or of every open batch when none is given, as known passages, and removes the
 * batches' chunk folders. A file stays marked as unread while another open batch still contains text from it. The passages are also
 * kept in the session's list of read passages, so that a fix of one of them can be recognised. Returns the number of batches closed.
 */
export function closeBatches(sessionId, numbers, env = process.env, keepRead = 200) {
  let closed = 0;
  updateSession(
    sessionId,
    (session) => {
      const batches = session.batches ?? {};
      const which = numbers?.length ? numbers.map(String).filter((n) => batches[n]) : Object.keys(batches);
      const done = which.flatMap((n) => batches[n].passages);
      addKnown(done.map((p) => p.key), env);
      for (const n of which) {
        fs.rmSync(batches[n].dir, { recursive: true, force: true });
        delete batches[n];
      }
      const stillOpen = new Set(Object.values(batches).flatMap((b) => b.passages.map((p) => keyOf(p.path))));
      clearUnread([...new Set(done.map((p) => p.path))].filter((p) => !stillOpen.has(keyOf(p))), env);
      session.read = [...(session.read ?? []), ...done].slice(-keepRead);
      closed = which.length;
    },
    env,
  );
  return closed;
}
