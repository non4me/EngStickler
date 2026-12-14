// The journal of a repository. It holds the registry of the repository's significant documents, the batch of text that
// the readers are reading, and the passages that they have read recently.
//
// A passage is known when the readers have read it, or when it existed before EngStickler began to watch the repository.
// Known passages are recorded as hashes of their text in one list, kept apart from the journals and shared by all
// repositories, so a passage read in one repository is known in all of them. The journal of each repository is stored
// in the state folder, so nothing is written into the repository.
import fs from "node:fs";
import path from "node:path";
import { stateDir, claudeDir, docsConfig } from "./config.mjs";
import { significantDocuments } from "./discover.mjs";
import { matchesAny } from "./glob.mjs";
import { passages } from "./extract.mjs";
import { headCommit, branchHeads, userEmail, blobs, commitsSince, treeFiles } from "./git.mjs";
import { knownPassages, addKnown, passageKey, keyOf, sha1, readJson, updateJson } from "./store.mjs";
import { likeness, writeChunks } from "./pending.mjs";
import { termFiles } from "./terms.mjs";

const toSlash = (p) => p.replace(/\\/g, "/");

export const journalId = (root) => sha1(keyOf(root)).slice(0, 16);
export const journalDir = (root, env = process.env) => path.join(stateDir(env), "projects", journalId(root));
const journalFile = (root, env) => `${journalDir(root, env)}.json`;

const empty = (root) => ({ root: toSlash(path.resolve(root)), files: {}, checkpoint: null, baselineAt: null, nextBatch: 1, batch: null, read: [] });
export const loadJournal = (root, env = process.env) => ({ ...empty(root), ...readJson(journalFile(root, env), {}) });
/** Reads, changes and saves the journal under its lock. */
export const updateJournal = (root, fn, env = process.env) => updateJson(journalFile(root, env), empty(root), (j) => fn({ ...empty(root), ...j }));

/** How the readers read a file: as Markdown, as JSON strings, or as code comments. */
export function kindOf(rel) {
  if (/\.(md|mdx)$/i.test(rel)) return "markdown";
  if (/\.json$/i.test(rel)) return "json";
  if (/\.(ts|tsx|js|mjs|cjs|py)$/i.test(rel)) return "code";
  return null;
}

/** Whether the repository at `root` is ~/.claude, whose documents are the user's own instructions. */
export const isUserRoot = (root, env = process.env) => keyOf(root) === keyOf(claudeDir(env));

const passageKeys = (text, kind) => passages(text, kind).map((p) => passageKey(p.text));
const words = (s) => (s.match(/\S+/g) ?? []).length;

/**
 * Builds the baseline of a repository that has no journal yet: the text that existed before EngStickler watched it
 * becomes known without being read. That text is every passage of the significant documents at HEAD and at the head
 * of each local branch. It also includes the current text of the documents that git ignores. Uncommitted text in the files
 * that git tracks stays unknown, because it is the work being committed. In a repository with no commits, all of its
 * text is uncommitted. When that text contains more than `limits.baselineWords` words, it also becomes known. Returns a note for the
 * agent when that happens, and an empty string otherwise.
 */
export function ensureBaseline(root, cfg, env = process.env) {
  if (loadJournal(root, env).baselineAt) return "";
  const docs = significantDocuments(root, cfg, env);
  const globs = docsConfig(cfg, root);
  const tracked = [...docs].filter(([, s]) => s.has("git")).map(([rel]) => rel);
  const ignored = [...docs].filter(([, s]) => !s.has("git")).map(([rel]) => rel);
  const keys = [];
  const heads = branchHeads(root);
  const committed = heads.flatMap((h) => treeFiles(root, h).filter((rel) => matchesAny(rel, globs.include) && !matchesAny(rel, globs.exclude)).map((rel) => `${h}:${rel}`));
  for (const [name, text] of blobs(root, committed)) {
    keys.push(...passageKeys(text, kindOf(name.slice(name.indexOf(":") + 1))));
  }
  const read = (rel) => {
    try {
      return fs.readFileSync(path.join(root, rel), "utf8");
    } catch {
      return "";
    }
  };
  for (const rel of ignored) keys.push(...passageKeys(read(rel), kindOf(rel)));
  let note = "";
  if (!heads.length) {
    const known = knownPassages(env);
    const fresh = tracked.flatMap((rel) => passages(read(rel), kindOf(rel))).filter((p) => !known.has(passageKey(p.text)));
    const count = fresh.reduce((n, p) => n + words(p.text), 0);
    if (count > cfg.limits.baselineWords) {
      keys.push(...fresh.map((p) => passageKey(p.text)));
      note = `EngStickler: this repository has no commits yet. The ${count} words of its documents were recorded as known without being read.`;
    }
  }
  addKnown(keys, env);
  const head = headCommit(root);
  updateJournal(root, (j) => Object.assign(j, { baselineAt: new Date().toISOString(), checkpoint: j.checkpoint ?? head }), env);
  return note;
}

/**
 * Records as known, without reading them, the passages that other authors added in the commits since the checkpoint, the commit that `setCheckpoint` recorded.
 * A commit added a passage when one of its documents contains the passage and the same document in the commit's parent
 * does not. A commit is by a different author when the author's email address differs from the user's. Returns the number of passages recorded.
 */
export function absorbOtherAuthors(root, cfg, env = process.env) {
  const { checkpoint } = loadJournal(root, env);
  const me = userEmail(root);
  const theirs = commitsSince(root, checkpoint).filter((c) => c.email && c.email !== me);
  const names = [];
  for (const c of theirs) {
    for (const rel of c.paths.filter((p) => kindOf(p))) {
      names.push(`${c.sha}:${rel}`);
      if (c.parent) names.push(`${c.parent}:${rel}`);
    }
  }
  const texts = blobs(root, names);
  const keys = [];
  for (const c of theirs) {
    for (const rel of c.paths.filter((p) => kindOf(p))) {
      const now = texts.get(`${c.sha}:${rel}`);
      if (now === undefined) continue;
      const before = new Set(passageKeys(texts.get(`${c.parent}:${rel}`) ?? "", kindOf(rel)));
      keys.push(...passageKeys(now, kindOf(rel)).filter((k) => !before.has(k)));
    }
  }
  addKnown(keys, env);
  return keys.length;
}

/**
 * Finds the passages of the significant documents that no reader has read, and returns them by file, each file with
 * its stamp. The stamp contains the sources that make the file significant, its size, its modification time and the
 * hash of its content. A file whose size and modification time match its entry in the registry is not opened. A file
 * whose content matches its entry is not parsed. The stamps of the files that have nothing unread are returned in `settled`, for
 * `recordSettled` to write into the registry.
 */
export function unreadDocuments(root, cfg, env = process.env) {
  const registry = loadJournal(root, env).files;
  const known = knownPassages(env);
  const pending = [];
  const settled = {};
  for (const [rel, sources] of significantDocuments(root, cfg, env)) {
    const abs = path.join(root, rel);
    let st;
    try {
      st = fs.statSync(abs);
    } catch {
      continue;
    }
    const entry = registry[rel];
    // The modification time is rounded to the millisecond, the precision to which tools usually set it.
    const stamp = { sources: [...sources].sort(), size: st.size, mtimeMs: Math.round(st.mtimeMs) };
    if (entry && entry.size === st.size && entry.mtimeMs === stamp.mtimeMs) continue;
    let text;
    try {
      text = fs.readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    stamp.hash = sha1(text);
    if (entry && entry.hash === stamp.hash) {
      settled[rel] = { ...stamp, checkedAt: entry.checkedAt };
      continue;
    }
    const seen = new Set();
    const fresh = passages(text, kindOf(rel)).filter((p) => {
      const k = passageKey(p.text);
      if (known.has(k) || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    if (fresh.length) pending.push({ path: abs, rel, kind: kindOf(rel), stamp, passages: fresh });
    else settled[rel] = { ...stamp, checkedAt: new Date().toISOString() };
  }
  return { pending, settled };
}

/** Writes the stamps of files that have nothing unread into the registry. */
export const recordSettled = (root, settled, env = process.env) =>
  Object.keys(settled).length && updateJournal(root, (j) => (Object.assign(j.files, settled), j), env);

/** Records the commit at HEAD as the checkpoint: the commits after it are the ones that `absorbOtherAuthors` looks at. */
export const setCheckpoint = (root, env = process.env) => updateJournal(root, (j) => Object.assign(j, { checkpoint: headCommit(root) }), env);

/**
 * Gives each pending passage its depth, the number of fixes that led to it, and its key. New text has depth 0. A passage
 * that is similar enough to a passage that the readers have read recently in the same file is a fix of that passage. Its
 * depth is that passage's depth plus one.
 */
export function withDepth(pending, read, minLikeness = 0.5) {
  return pending.map((f) => {
    const here = read.filter((p) => keyOf(p.path) === keyOf(f.path));
    return {
      ...f,
      passages: f.passages.map((ps) => {
        let depth = 0;
        let best = minLikeness;
        for (const p of here) {
          const l = likeness(ps.text, p.text);
          if (l >= best) {
            best = l;
            depth = p.depth + 1;
          }
        }
        return { ...ps, key: passageKey(ps.text), depth };
      }),
    };
  });
}

/**
 * Opens a batch for the session `sessionId`: records its passages in the journal and writes its chunks, one folder per
 * group. A group is `{name, readers, files}`, where `files` are pending files whose passages carry their keys and
 * depths. Returns the batch's number and, for each group, its chunks and the number of readers that read each chunk.
 */
export function openBatch(root, sessionId, groups, cfg, env = process.env) {
  let n = 0;
  const dir = journalDir(root, env);
  updateJournal(
    root,
    (j) => {
      n = j.nextBatch ?? 1;
      j.nextBatch = n + 1;
      j.batch = {
        n,
        session: sessionId,
        openedAt: Date.now(),
        dir: path.join(dir, `batch-${n}`),
        passages: groups.flatMap((g) => g.files.flatMap((f) => f.passages.map((p) => ({ path: f.path, key: p.key, text: p.text, depth: p.depth })))),
      };
      return j;
    },
    env,
  );
  fs.rmSync(path.join(dir, `batch-${n}`), { recursive: true, force: true });
  const terms = termFiles(cfg, env);
  const out = groups.map((g) => ({
    name: g.name,
    readers: g.readers,
    chunks: writeChunks(g.files, path.join(dir, `batch-${n}`, g.name), cfg.limits.chunkWords, { terms }),
  }));
  return { n, groups: out };
}

/** Whether the open batch, if any, counts as abandoned: no session marked it as read within `limits.batchHours`. */
export const isAbandoned = (batch, cfg) => !batch || Date.now() - batch.openedAt > cfg.limits.batchHours * 3600 * 1000;

/**
 * Closes the open batch. Its passages become known. They also join the passages that were read recently, so that a fix of one of
 * them can be recognised. Removes the batch's chunks. Returns the number of the closed batch, or 0 when none was open or
 * when `n` is the number of a different batch.
 */
export function closeBatch(root, n, env = process.env, keepRead = 200) {
  let closed = 0;
  updateJournal(
    root,
    (j) => {
      if (!j.batch || (n && String(j.batch.n) !== String(n))) return j;
      addKnown(j.batch.passages.map((p) => p.key), env);
      j.read = [...(j.read ?? []), ...j.batch.passages.map(({ path: p, text, depth }) => ({ path: p, text, depth }))].slice(-keepRead);
      fs.rmSync(j.batch.dir, { recursive: true, force: true });
      j.lastBatchPaths = [...new Set(j.batch.passages.map((p) => p.path))];
      closed = j.batch.n;
      j.batch = null;
      return j;
    },
    env,
  );
  return closed;
}
