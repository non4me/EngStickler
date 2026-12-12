#!/usr/bin/env node
// The single entry point for EngStickler's hooks: session-start | pre-edit | post-edit | stop | pre-bash | post-bash.
// A hook never calls a model. It finds the English that changed and tells the agent which readers to run.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, classify, stateDir } from "../lib/config.mjs";
import { termFiles, termsSection } from "../lib/terms.mjs";
import { languageInfo, listLanguages } from "../lib/languages.mjs";
import { getSession, saveSession, newSession, updateSession, isChecked, messageKey, sessionDir, knownPassages, passageKey, unreadFiles, keyOf, claimWrites } from "../lib/store.mjs";
import { ensureSetUp, absorb, absorbHead, changedSince, loadSession, prepareBatch, readerLines, projectRoot, openKeys } from "../lib/pending.mjs";
import { loadCalques, instantFindings, formatInstant } from "../lib/instant.mjs";
import { isCommit, commitMessage } from "../lib/git.mjs";
import { isEnglishProse, passages, jsonStrings, useLanguage } from "../lib/extract.mjs";
import { warnings } from "../lib/log.mjs";

const env = process.env;
const cfg = loadConfig(env);
const lang = languageInfo(cfg.language);
useLanguage(lang?.code);
const es = fileURLToPath(new URL("./es.mjs", import.meta.url));

const readStdin = async () => {
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s.trim() ? JSON.parse(s) : {};
};
const print = (o) => process.stdout.write(JSON.stringify(o));

function procedure(id) {
  const lines = [
    `EngStickler checks the English you write to files and to commit messages for this user, who talks to you in ${lang.name}.`,
    `Write English that says what the user means; never translate word for word from ${lang.name}.`,
    "",
    "Keep your last message where the user can read it:",
    `- In a response in which a hook said that you wrote English, run before the last message: node "${es}" open ${id}. ` +
      "Start in the background the readers it names, then write the message. " +
      "The end of the response then has nothing to hold back, and nothing appears after your message. In any other response, do not run it.",
    "- When a reader's report arrives while the user has not yet answered your last message, run nothing and write nothing. " +
      "Act on the report after the user answers, before your next message to the user.",
    "",
    'When a message that begins "EngStickler:" holds back your response or a commit, or names chunk files:',
    "1. Start the readers `engstickler:reader` on each chunk file the message names, in the background. " +
      "The message says how many readers to run in parallel on each chunk and what to give them. " +
      "End your response without waiting for them, and act on their reports when they arrive.",
    `2. Compare each reader's ${lang.name} translation with what you meant. Where they agree, keep the English. ` +
      "Where they differ, or where a reader reports a phrase that reads two ways or that a native writer would not use, rewrite the English. " +
      "Search for each flagged phrase in the other files that EngStickler checks, and fix every occurrence.",
    "3. Never change the meaning the user intended without the user's agreement: propose such a change instead. " +
      "You may reject a finding you judge to be a false alarm, but give your reason.",
    `4. Log every error you confirmed: pipe a JSON array of objects with the keys "phrase", "correction", ` +
      `"kind" (calque, collocation, ambiguity or grammar), "file" and "check" (batch or commit) to: node "${es}" log`,
    "5. Mark the batch as read with the command the message gives.",
    "A commit waits until every batch is marked as read.",
    "Start the readers only on the chunk files that EngStickler names, never on your own initiative: " +
      "not on a draft, not on a text before you show it to the user, and not on a text that you only read.",
    "In your answer to the user, say in one short line what was fixed. Do not show the findings.",
  ];
  const w = warnings(cfg.limits.warnings, env);
  if (w) lines.push("", "Errors previously found in English written for this user. Avoid them:", w);
  return lines.join("\n");
}

// The prose of an edit's new text that the instant check reads: comments in code, strings in JSON,
// and, for a whole file written at once, only the passages that are not known.
function editProse(abs, c, ti) {
  if (typeof ti.content === "string") {
    const known = knownPassages(env);
    return passages(ti.content, c.kind).filter((p) => !known.has(passageKey(p.text)));
  }
  const fragments = [ti.new_string, ...(ti.edits ?? []).map((e) => e.new_string)].filter((x) => typeof x === "string");
  return fragments.flatMap((f) => (c.kind === "json" ? jsonStrings(f).filter((p) => isEnglishProse(p.text)) : passages(f, c.kind)));
}

/**
 * The note that tells the agent to open a batch before its last message, given once per response. The first file with a
 * passage that is neither known nor in an open batch sets the session's flag. Opening a batch clears the flag. `kindOf`
 * gives a file's kind, or null when the file is out of scope.
 */
function oweNote(id, paths, kindOf) {
  const s = loadSession(id, env);
  if (s.owed || !paths.length) return "";
  const known = knownPassages(env);
  const open = openKeys(s);
  const unread = paths.some((p) => {
    const kind = kindOf(p);
    if (!kind) return false;
    let text;
    try {
      text = fs.readFileSync(p, "utf8");
    } catch {
      return false;
    }
    return passages(text, kind).some((ps) => !known.has(passageKey(ps.text)) && !open.has(passageKey(ps.text)));
  });
  if (!unread) return "";
  let first = false;
  updateSession(id, (x) => ((first = !x.owed), Object.assign(x, { owed: true })), env);
  // A subagent's tool calls trigger the same hooks under the same session id, so the note to open a batch tells a
  // subagent to ignore the note.
  return first
    ? `EngStickler: you wrote English to a file in this response. If you are a subagent, ignore this note. ` +
        `Otherwise run, before the last message of this response: node "${es}" open ${id}`
    : "";
}

const mtimeOf = (p) => {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return null;
  }
};

/**
 * Returns the files in `changed` that were written by the command this session ran. This session claims their latest
 * writes. A file whose latest write another session has already claimed belongs to that session. An example is a file
 * that the other session edited with the edit tools while the command ran.
 */
const ownWrites = (id, changed) => claimWrites(changed.map((p) => ({ path: p, mtimeMs: mtimeOf(p) })), id, env).map((f) => f.path);

const IMPORTS_TEXT = /(^|[\s;&|(])git(\.exe)?(\s+-C\s+\S+)?\s+(checkout|switch|pull|merge|rebase|reset|restore|stash|cherry-pick|am|revert|clone)\b/;

async function main() {
  const event = process.argv[2];
  const input = await readStdin();
  if (!lang) {
    // With no language set, EngStickler checks nothing; the session start says how to set one.
    if (event !== "session-start") return;
    const notice =
      `EngStickler is installed but checks nothing: no language is set. To set one, write ` +
      `{"language": "<code>"} to ${path.join(stateDir(env), "config.json")}, where <code> is one of: ${listLanguages().join(", ")}.`;
    return print({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: notice } });
  }
  const id = input.session_id || "default";
  const cwd = input.cwd || process.cwd();
  const ti = input.tool_input ?? {};

  if (event === "session-start") {
    const fresh = input.source === "startup" || input.source === "clear" || !input.source;
    if (fresh || !getSession(id, env)) saveSession(id, newSession(), env);
    // The first session in a project, and the first one at all, record the text that already exists.
    ensureSetUp(cwd, cfg, env);
    return print({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: procedure(id) } });
  }

  if (event === "pre-edit") {
    const p = ti.file_path ?? ti.notebook_path;
    if (!p) return;
    const abs = path.resolve(cwd, p);
    if (!classify(abs, cfg, { cwd, env })) return;
    const s = loadSession(id, env);
    const seen = [...s.touched, ...(s.changed ?? [])].some((x) => keyOf(x) === keyOf(abs));
    // The first time the agent touches a file, its text so far is not the agent's: it becomes known,
    // unless some session is still waiting for its English to be read.
    if (!seen && !unreadFiles(env)[keyOf(abs)] && fs.existsSync(abs)) absorb([abs], cfg, { cwd, env });
    if (!seen) updateSession(id, (x) => (x.touched.push(abs), x), env);
    return;
  }

  if (event === "post-edit") {
    const p = ti.file_path ?? ti.notebook_path;
    if (!p) return;
    const abs = path.resolve(cwd, p);
    const c = classify(abs, cfg, { cwd, env });
    if (!c) return;
    // This session claims the write that the edit made, so that a command that another session runs at the same time
    // cannot claim it.
    const mtimeMs = mtimeOf(abs);
    if (mtimeMs !== null) claimWrites([{ path: abs, mtimeMs }], id, env);
    const prose = editProse(abs, c, ti).map((x) => x.text).join("\n\n");
    const found = instantFindings(prose, { calques: loadCalques(lang.code), sentenceWords: cfg.limits.sentenceWords, article: c.article });
    const texts = [found.length ? formatInstant(found, c.rel) : "", oweNote(id, [abs], () => c.kind)].filter(Boolean);
    if (!texts.length) return;
    return print({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: texts.join("\n\n") } });
  }

  if (event === "stop") {
    // The readers run in the background, so the end of a response is held back at most once, for the agent to start them.
    if (input.stop_hook_active) return;
    // A fix of a fix that was already read again is accepted as it is.
    const batch = prepareBatch({ sessionId: id, cwd, cfg, env });
    if (!batch) return;
    const reason = [
      `EngStickler: the English written in this response has not been read yet (batch ${batch.n}).`,
      "Start the readers in the background (run_in_background), and do not wait for them.",
      ...readerLines(batch, { root: projectRoot(cwd), language: lang.name, readers: cfg.limits.readers }),
      "Then end your response.",
      `When the readers report, follow the EngStickler procedure given at the start of the session, and mark the batch as read with: node "${es}" checked ${id} ${batch.n}`,
    ];
    return print({ decision: "block", reason: reason.join("\n") });
  }

  if (event === "pre-bash") {
    const cmd = ti.command ?? "";
    const deny = (reason) => print({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
    const open = Object.keys(loadSession(id, env).batches ?? {});
    if (open.length && isCommit(cmd)) {
      return deny(
        [
          `EngStickler: the English of ${open.length > 1 ? "batches" : "batch"} ${open.join(", ")} has not been read, or the readers' findings on that English are not settled.`,
          "Wait for the readers, and fix what they report, as the EngStickler procedure says. Then mark each batch as read with:",
          ...open.map((n) => `node "${es}" checked ${id} ${n}`),
          "After that, run the commit again.",
        ].join("\n"),
      );
    }
    // A commit made before the end of the response would include the English written in the response before anyone had read it.
    const batch = isCommit(cmd) && prepareBatch({ sessionId: id, cwd, cfg, env });
    if (batch) {
      return deny(
        [
          `EngStickler: the English written in this response has not been read yet (batch ${batch.n}).`,
          ...readerLines(batch, { root: projectRoot(cwd), language: lang.name, readers: cfg.limits.readers }),
          "Fix what the readers report, as the EngStickler procedure says. Then mark the batch as read with:",
          `node "${es}" checked ${id} ${batch.n}`,
          "After that, run the commit again.",
        ].join("\n"),
      );
    }
    // The time before the command: a file it changes is found by its date afterwards.
    updateSession(id, (x) => Object.assign(x, { bashSince: x.bashSince ?? Date.now() }), env);
    const dir = sessionDir(id, env);
    if (isCommit(cmd)) {
      const parsed = commitMessage(cmd, cwd);
      if (parsed.unreadable) {
        return deny("EngStickler: this commit's message cannot be read from the command. Write the message to a file and commit with: git commit -F <file>");
      }
      const msg = parsed.message;
      if (msg && isEnglishProse(msg) && !isChecked("commit", messageKey(msg), env)) {
        fs.mkdirSync(dir, { recursive: true });
        const chunk = path.join(dir, "commit-chunk.md");
        fs.writeFileSync(chunk, termsSection(msg, termFiles(cfg, env)) + `### commit message · message\n\n${msg}\n`);
        fs.writeFileSync(path.join(dir, "commit-message.txt"), msg);
        return deny(
          [
            "EngStickler: the commit message has not been read yet.",
            ...readerLines({ chunks: [{ file: chunk, words: msg.split(/\s+/).filter(Boolean).length }] }, { root: projectRoot(cwd), language: lang.name, readers: cfg.limits.readers }),
            "Fix the message as the EngStickler procedure says.",
            `Then mark the final message as read: pipe it to node "${es}" checked-commit ${id}`,
            "(with nothing piped in, the message as it stands in the chunk is marked).",
            "After that, run the commit again with that message.",
          ].join("\n"),
        );
      }
    }
    return;
  }

  if (event === "post-bash") {
    const cmd = ti.command ?? "";
    const s = loadSession(id, env);
    const scanStart = Date.now();
    const since = (s.bashSince ?? s.lastScan ?? scanStart) - 1000;
    const changed = changedSince(since, cwd, cfg, env);
    if (IMPORTS_TEXT.test(cmd)) {
      // A checkout, a pull, a merge or a similar git command can bring in only the text that git has at HEAD. That text becomes known
      // without being read. The rest of each file, including anything that a script on the same command line wrote, is read as usual.
      const unread = unreadFiles(env);
      absorbHead(changed.filter((p) => !unread[keyOf(p)]), cfg, { cwd, env });
    }
    const mine = ownWrites(id, changed);
    updateSession(
      id,
      (x) => {
        for (const p of mine) if (!x.changed.some((y) => keyOf(y) === keyOf(p))) x.changed.push(p);
        return Object.assign(x, { bashSince: null, lastScan: scanStart });
      },
      env,
    );
    const note = oweNote(id, mine, (p) => classify(p, cfg, { cwd, env })?.kind);
    if (note) print({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: note } });
  }
}

main().catch((e) => {
  // A fault in EngStickler must never stop the user's work: report it and let the action proceed.
  process.stderr.write(`EngStickler hook error: ${e?.stack ?? e}\n`);
  process.exit(0);
});
