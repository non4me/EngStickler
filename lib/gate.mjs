// The check that runs when the agent commits. It decides whether a commit may proceed or must wait for the readers.
//
// The readers read only the passages that no reader has read. These passages come from three places:
// - the significant documents that changed since the last check;
// - the documentation comments of the files that the commit includes;
// - the commit message.
// The message is read only when something else is read, or when it is a fix of a message that the readers read before.
import fs from "node:fs";
import path from "node:path";
import { docsConfig } from "./config.mjs";
import { matchesAny } from "./glob.mjs";
import { passages } from "./extract.mjs";
import { commitPlan, commitMessage, unstagedFiles, blobs } from "./git.mjs";
import { knownPassages, addKnown, passageKey } from "./store.mjs";
import {
  loadJournal,
  ensureBaseline,
  absorbOtherAuthors,
  unreadDocuments,
  recordSettled,
  setCheckpoint,
  withDepth,
  openBatch,
  isAbandoned,
  discardBatch,
  isUserRoot,
  kindOf,
  readerLines,
  markReadLines,
} from "./journal.mjs";
import { loadCalques, instantFindings, formatInstant } from "./instant.mjs";

/** The path under which the passages of the commit message are kept in a batch and recorded among the passages that the readers have read. */
export const MESSAGE = "commit message";

const toSlash = (p) => p.replace(/\\/g, "/");

/**
 * Splits the pending files by the depth of their passages. Returns three lists:
 * - `now`, each file with its passages of depth 0. The readers read these passages for the first time.
 * - `fixes`, each file with its passages whose depth is at most `limits.rereads`. The readers read these passages as fixes.
 * - `accepted`, the keys of the passages whose depth is greater. These fixes are accepted without being read.
 */
function byDepth(files, read, rereads) {
  const now = [];
  const fixes = [];
  const accepted = [];
  for (const f of withDepth(files, read)) {
    const first = f.passages.filter((p) => p.depth === 0);
    const again = f.passages.filter((p) => p.depth > 0 && p.depth <= rereads);
    accepted.push(...f.passages.filter((p) => p.depth > rereads).map((p) => p.key));
    if (first.length) now.push({ ...f, passages: first });
    if (again.length) fixes.push({ ...f, passages: again });
  }
  return { now, fixes, accepted };
}

/**
 * Checks a shell command. Returns `null` when the command contains no commit, or when the commit runs outside a git
 * work tree. Returns `{ allow: true }` when the commit may proceed, and `{ deny: <reason> }` when the commit must wait.
 * `es` is the path to es.mjs, and `language` is the user's language as `languageInfo` returns it. `shell` is the shell
 * that runs the command, "bash" or "powershell", for which the commands in the reason are quoted.
 */
export function gate({ command, cwd, sessionId, cfg, env = process.env, es, language, shell = null }) {
  const plan = commitPlan(command, cwd);
  if (!plan) return null;
  const { root } = plan;
  const parsed = commitMessage(command, cwd);
  if (parsed.unreadable) {
    return { deny: "EngStickler: this commit's message cannot be read from the command. Write the message to a file and commit with: git commit -F <file>" };
  }
  const journal = loadJournal(root, env);
  if (journal.batch && !isAbandoned(journal.batch, cfg)) {
    const n = journal.batch.n;
    if (journal.batch.session !== sessionId) {
      return {
        deny:
          `EngStickler: another session's readers are reading batch ${n} of this repository. Commit after that session ` +
          `has marked the batch as read. A batch that no session marks as read within ${cfg.limits.batchHours} hours is dropped.`,
      };
    }
    return {
      deny: [
        `EngStickler: batch ${n} has not been marked as read.`,
        "Run the readers that the message which opened the batch named, fix what they report, and stage your fixes.",
        ...markReadLines(es, root, n, "Then mark the batch as read with:", shell),
        "After that, run the commit again.",
      ].join("\n"),
    };
  }
  if (journal.batch) discardBatch(root, env);
  const note = ensureBaseline(root, cfg, env);
  absorbOtherAuthors(root, cfg, env);

  // The agent's fixes in the files that the commit includes must be staged. Otherwise the commit would take the
  // versions that the readers found fault with.
  const unstaged = new Set(unstagedFiles(root));
  const byCommand = new Set(plan.byCommand);
  const unstagedFixes = (journal.lastBatchPaths ?? [])
    .filter((p) => p !== MESSAGE)
    .map((p) => toSlash(path.relative(root, p)))
    .filter((rel) => plan.staged.includes(rel) && unstaged.has(rel) && !byCommand.has(rel));
  if (unstagedFixes.length) {
    return {
      deny: [
        "EngStickler: the commit includes files whose fixes are not staged, so it would take the versions that the readers found fault with:",
        ...unstagedFixes.map((rel) => `- ${rel}`),
        "Stage them with git add, and run the commit again.",
      ].join("\n"),
    };
  }

  const docs = docsConfig(cfg, root);
  const { pending: documents, settled } = unreadDocuments(root, cfg, env);
  recordSettled(root, settled, env);
  const known = knownPassages(env);
  const unknown = (list) => list.filter((p) => !known.has(passageKey(p.text)));

  // A documentation comment is read only when the commit adds or changes it. A comment that one of the commit's files
  // already has at HEAD is not read, whether it existed before EngStickler first saw the repository or git brought it in.
  const files = [...new Set([...plan.staged, ...plan.byCommand])].filter((rel) => kindOf(rel) === "code" && !matchesAny(rel, docs.exclude));
  const atHead = new Set();
  for (const text of blobs(root, files.map((rel) => `HEAD:${rel}`)).values()) {
    for (const p of passages(text, "doc")) atHead.add(passageKey(p.text));
  }
  const comments = [];
  for (const rel of files) {
    let text;
    try {
      text = fs.readFileSync(path.join(root, rel), "utf8");
    } catch {
      continue;
    }
    const fresh = unknown(passages(text, "doc")).filter((p) => !atHead.has(passageKey(p.text)));
    if (fresh.length) comments.push({ path: path.join(root, rel), rel, passages: fresh });
  }
  const said = parsed.message ? unknown(passages(parsed.message, "markdown")) : [];
  const message = said.length ? [{ path: MESSAGE, rel: MESSAGE, passages: said }] : [];

  const { rereads } = cfg.limits;
  const read = journal.read ?? [];
  const d = byDepth(documents, read, rereads);
  const c = byDepth(comments, read, rereads);
  const m = byDepth(message, read, rereads);
  const accepted = [...d.accepted, ...c.accepted, ...m.accepted];
  if (accepted.length) addKnown(accepted, env);

  const others = [...d.now, ...d.fixes, ...c.now, ...c.fixes];
  if (!others.length && !m.fixes.length) {
    setCheckpoint(root, env);
    return { allow: true };
  }

  const groups = [
    { name: "documents", readers: isUserRoot(root, env) ? cfg.limits.otherReaders : cfg.limits.readers, files: d.now },
    { name: "other", readers: cfg.limits.otherReaders, files: [...c.now, ...m.now] },
    { name: "fixes", readers: cfg.limits.rereadReaders, files: [...d.fixes, ...c.fixes, ...m.fixes] },
  ].filter((g) => g.files.length);
  const batch = openBatch(root, sessionId, groups, cfg, env);

  // The instant check of calques and long sentences runs on the same passages, file by file.
  const calques = loadCalques(language.code);
  const texts = new Map();
  for (const f of groups.flatMap((g) => g.files)) texts.set(f.rel, [...(texts.get(f.rel) ?? []), ...f.passages.map((p) => p.text)]);
  const instant = [...texts]
    .map(([rel, list]) => {
      const article = rel !== MESSAGE && matchesAny(rel, docs.articles ?? []);
      const found = instantFindings(list.join("\n\n"), { calques, sentenceWords: cfg.limits.sentenceWords, article });
      return found.length ? formatInstant(found, rel) : "";
    })
    .filter(Boolean);

  return {
    deny: [
      ...(note ? [note] : []),
      `EngStickler: this commit waits until the readers have read the English that changed since the last check (batch ${batch.n}).`,
      "Run these readers in the foreground, all at the same time, and wait for their reports:",
      ...readerLines(batch.groups, { root, language: language.name }),
      "Fix what the readers report, as the EngStickler procedure says, and stage your fixes.",
      ...markReadLines(es, root, batch.n, "Then mark the batch as read with:", shell),
      "After that, run the commit again. A second, smaller round reads the sentences that you fixed.",
      "A subagent cannot run the readers. If you are a subagent, leave this commit to the main agent.",
      ...instant,
    ].join("\n"),
  };
}
