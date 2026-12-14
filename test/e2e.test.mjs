// End-to-end tests: the hook and the command-line script run as separate processes, as Claude Code runs them,
// against a temporary git repository, a temporary home and a temporary state folder. No model is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(here, "..", "scripts", "hook.mjs");
const ES = path.join(here, "..", "scripts", "es.mjs");

function setup({ language = "ru" } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "es-e2e-"));
  const proj = path.join(base, "proj");
  const env = {
    ...process.env,
    ENGSTICKLER_HOME: path.join(base, "state"),
    ENGSTICKLER_USER_HOME: path.join(base, "home"),
    GIT_CONFIG_GLOBAL: path.join(base, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  fs.mkdirSync(path.join(proj, "docs"), { recursive: true });
  fs.mkdirSync(path.join(base, "home", ".claude"), { recursive: true });
  fs.mkdirSync(env.ENGSTICKLER_HOME, { recursive: true });
  if (language) fs.writeFileSync(path.join(env.ENGSTICKLER_HOME, "config.json"), JSON.stringify({ language }));
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n");
  const git = (...args) => spawnSync("git", ["-C", proj, ...args], { env, encoding: "utf8" });
  git("init", "-q");
  const paras = Array.from({ length: 20 }, (_, i) => `Paragraph ${i} of the guide says one plain thing about the tool.`);
  fs.writeFileSync(path.join(proj, "docs", "guide.md"), paras.join("\n\n") + "\n");
  fs.writeFileSync(path.join(proj, "CLAUDE.md"), "This file tells the agent how the project is organised.\n");
  fs.writeFileSync(path.join(proj, "src.js"), "// Reads the configuration of the user.\nconst a = 1;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "Initial commit of the test project");
  return { base, proj, env, git, paras };
}

function hook(ctx, event, input) {
  const r = spawnSync(process.execPath, [HOOK, event], { input: JSON.stringify({ cwd: ctx.proj, session_id: "s1", ...input }), env: ctx.env, encoding: "utf8" });
  assert.equal(r.stderr, "", r.stderr);
  return { code: r.status, out: r.stdout ? JSON.parse(r.stdout) : null };
}

function es(ctx, args, input = "") {
  const r = spawnSync(process.execPath, [ES, ...args], { input, env: ctx.env, cwd: ctx.proj, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

// Rewrites a file the way a script would, with no Edit tool, and moves its mtime past any earlier one.
let tick = 0;
function rewrite(file, text) {
  fs.writeFileSync(file, text);
  const t = new Date(Date.now() + 5000 + ++tick * 1000);
  fs.utimesSync(file, t, t);
}

test("no language set: the session start says how to set one, and nothing is checked", () => {
  const ctx = setup({ language: null });
  const { out } = hook(ctx, "session-start", { source: "startup" });
  assert.match(out.hookSpecificOutput.additionalContext, /no language is set/);
  rewrite(path.join(ctx.proj, "docs", "guide.md"), "A paragraph nobody reads, since no language is set.\n");
  assert.equal(hook(ctx, "stop", { stop_hook_active: false }).out, null);
});

test("session start: the procedure for the agent", () => {
  const ctx = setup();
  const { out } = hook(ctx, "session-start", { source: "startup" });
  assert.match(out.hookSpecificOutput.additionalContext, /engstickler:reader/);
  assert.match(out.hookSpecificOutput.additionalContext, /Russian/);
});

// Runs a command the way the agent does: the hooks before and after it, and the change that the command makes between them.
// Returns what the hook after the command prints.
function script(ctx, file, text, command = "node fix.mjs") {
  hook(ctx, "pre-bash", { tool_name: "Bash", tool_input: { command } });
  rewrite(file, text);
  return hook(ctx, "post-bash", { tool_name: "Bash", tool_input: { command } }).out;
}

test("stop: a paragraph a script changed is sent alone; after checked the stop passes", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  const guide = path.join(ctx.proj, "docs", "guide.md");
  const paras = [...ctx.paras];
  paras[7] = "Paragraph seven now explains how the readers check the English.";
  script(ctx, guide, paras.join("\n\n") + "\n");
  const { out } = hook(ctx, "stop", { stop_hook_active: false });
  assert.equal(out.decision, "block");
  const chunk = out.reason.match(/- (\S+chunk-1\.md)/)[1];
  const text = fs.readFileSync(chunk, "utf8");
  assert.match(text, /readers check the English/);
  assert.doesNotMatch(text, /Paragraph 6 /);
  assert.match(out.reason, /checked s1/);
  es(ctx, ["checked", "s1"]);
  assert.equal(hook(ctx, "stop", { stop_hook_active: false }).out, null);
  paras[8] = "Paragraph eight is changed again after the check was made.";
  script(ctx, guide, paras.join("\n\n") + "\n");
  assert.equal(hook(ctx, "stop", { stop_hook_active: false }).out.decision, "block");
});

test("stop: text changed by hand, with no command of the agent, is not sent", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  rewrite(path.join(ctx.proj, "docs", "guide.md"), "The user wrote this paragraph by hand between two responses.\n");
  assert.equal(hook(ctx, "stop", { stop_hook_active: false }).out, null);
});

test("stop: the readers run in the background; the end of a response is held back once, and its English stays unread until marked as read", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  const guide = path.join(ctx.proj, "docs", "guide.md");
  const paras = [...ctx.paras];
  paras[1] = "A new second paragraph that nobody has read yet.";
  script(ctx, guide, paras.join("\n\n") + "\n");
  const first = hook(ctx, "stop", { stop_hook_active: false }).out;
  assert.equal(first.decision, "block");
  assert.match(first.reason, /in the background/);
  assert.match(first.reason, /checked s1 1\b/);
  // The agent has started the readers and ends its response: the second run of the stop hook lets the response end.
  assert.equal(hook(ctx, "stop", { stop_hook_active: true }).out, null);
  // The batch that is still being read does not hold back a later response that writes nothing new.
  assert.equal(hook(ctx, "stop", { stop_hook_active: false }).out, null);
  assert.match(es(ctx, ["pending", "s1"]), /guide\.md/);
  // New English text goes into a batch of its own; the first batch's chunk is kept for the readers still reading it.
  const firstChunk = first.reason.match(/- (\S+chunk-1\.md)/)[1];
  paras[9] = "Paragraph nine was written while the first batch was being read.";
  script(ctx, guide, paras.join("\n\n") + "\n");
  const second = hook(ctx, "stop", { stop_hook_active: false }).out;
  assert.match(second.reason, /checked s1 2\b/);
  const secondChunk = second.reason.match(/- (\S+chunk-1\.md)/)[1];
  assert.notEqual(secondChunk, firstChunk);
  assert.match(fs.readFileSync(firstChunk, "utf8"), /new second paragraph/);
  const text = fs.readFileSync(secondChunk, "utf8");
  assert.match(text, /while the first batch was being read/);
  assert.doesNotMatch(text, /new second paragraph/);
  es(ctx, ["checked", "s1", "1"]);
  assert.match(es(ctx, ["pending", "s1"]), /guide\.md/);
  es(ctx, ["checked", "s1", "2"]);
  assert.match(es(ctx, ["pending", "s1"]), /Nothing unread/);
});

test("es open: the batch is opened before the response ends, so the stop hook lets the response end and the agent's last message stays last", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  assert.match(es(ctx, ["open", "s1"]), /Nothing to read/);
  const guide = path.join(ctx.proj, "docs", "guide.md");
  const paras = [...ctx.paras];
  paras[4] = "Paragraph four was written just before the agent asks the user a question.";
  script(ctx, guide, paras.join("\n\n") + "\n");
  const out = es(ctx, ["open", "s1"]);
  assert.match(out, /batch 1\b/);
  assert.match(out, /in the background/);
  assert.match(out, /checked s1 1\b/);
  const chunk = out.match(/- (\S+chunk-1\.md)/)[1];
  assert.match(fs.readFileSync(chunk, "utf8"), /asks the user a question/);
  // The stop hook finds nothing unread, so it does not hold the response back.
  assert.equal(hook(ctx, "stop", { stop_hook_active: false }).out, null);
  // The batch stays open until it is marked as read, and holds back a commit as any batch does.
  assert.match(es(ctx, ["pending", "s1"]), /guide\.md/);
  es(ctx, ["checked", "s1", "1"]);
  assert.match(es(ctx, ["pending", "s1"]), /Nothing unread/);
});

test("session start: the procedure tells the agent to open the batch before its last message and to act on a report only after the user answers", () => {
  const ctx = setup();
  const text = hook(ctx, "session-start", { source: "startup" }).out.hookSpecificOutput.additionalContext;
  assert.match(text, /open s1\b/);
  assert.match(text, /In a response in which a hook said that you wrote English/);
  assert.match(text, /after the user answers/);
});

test("session start: the procedure starts the readers only on the chunks EngStickler names, and names no push, thorough check or wait before an approval", () => {
  const ctx = setup();
  const text = hook(ctx, "session-start", { source: "startup" }).out.hookSpecificOutput.additionalContext;
  assert.match(text, /Start the readers only on the chunk files that EngStickler names, never on your own/);
  assert.doesNotMatch(text, /push|thorough|approval/i);
});

// Edits a file with the edit tools, as the agent does: the hook before the edit, the edit, and the hook after it.
// Returns what the hook after the edit prints.
function edit(ctx, file, text) {
  hook(ctx, "pre-edit", { tool_name: "Edit", tool_input: { file_path: file } });
  fs.appendFileSync(file, `\n${text}\n`);
  return hook(ctx, "post-edit", { tool_name: "Edit", tool_input: { file_path: file, new_string: text } }).out;
}

test("post-edit: the first edit that adds English in a response gets the note to open a batch; a later edit gets it only after a batch is opened", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  const guide = path.join(ctx.proj, "docs", "guide.md");
  const first = edit(ctx, guide, "The agent added this paragraph in the response.");
  assert.match(first.hookSpecificOutput.additionalContext, /you wrote English to a file in this response\. If you are a subagent, ignore this note\./);
  assert.match(first.hookSpecificOutput.additionalContext, /open s1\b/);
  assert.equal(edit(ctx, guide, "The agent added one more paragraph in the response."), null);
  assert.match(es(ctx, ["open", "s1"]), /batch 1\b/);
  assert.match(edit(ctx, guide, "This paragraph was written after the batch was opened.").hookSpecificOutput.additionalContext, /open s1\b/);
  // The stop hook opens a batch too, and so clears the flag.
  assert.equal(hook(ctx, "stop", { stop_hook_active: false }).out.decision, "block");
  assert.match(edit(ctx, guide, "This paragraph was written in the next response.").hookSpecificOutput.additionalContext, /open s1\b/);
});

test("post-edit: the note and the instant check's findings come back in one text", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  const text = edit(ctx, path.join(ctx.proj, "docs", "guide.md"), "The tests run at a push.").hookSpecificOutput.additionalContext;
  assert.match(text, /"at a push"/);
  assert.match(text, /open s1\b/);
});

test("post-edit and post-bash: no note for an edit that adds only known text, or for a command that only reads", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  const src = path.join(ctx.proj, "src.js");
  hook(ctx, "pre-edit", { tool_name: "Edit", tool_input: { file_path: src } });
  fs.writeFileSync(src, "// Reads the configuration of the user.\nconst a = 2;\n");
  assert.equal(hook(ctx, "post-edit", { tool_name: "Edit", tool_input: { file_path: src, old_string: "const a = 1;", new_string: "const a = 2;" } }).out, null);
  // Paragraphs moved within a file are text the project already had.
  const guide = path.join(ctx.proj, "docs", "guide.md");
  hook(ctx, "pre-edit", { tool_name: "Edit", tool_input: { file_path: guide } });
  fs.writeFileSync(guide, [...ctx.paras].reverse().join("\n\n") + "\n");
  assert.equal(hook(ctx, "post-edit", { tool_name: "Edit", tool_input: { file_path: guide, new_string: ctx.paras[19] } }).out, null);
  // The edited files' modification times are set well before the commands, so that the commands find no file changed while they ran.
  const past = new Date(Date.now() - 60000);
  for (const f of [src, guide]) fs.utimesSync(f, past, past);
  for (const command of ["git status", "ls docs"]) {
    assert.equal(hook(ctx, "pre-bash", { tool_name: "Bash", tool_input: { command } }).out, null, command);
    assert.equal(hook(ctx, "post-bash", { tool_name: "Bash", tool_input: { command } }).out, null, command);
  }
  assert.match(es(ctx, ["open", "s1"]), /Nothing to read/);
});

test("post-bash: a command that writes English gets the note once in a response", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  const guide = path.join(ctx.proj, "docs", "guide.md");
  const paras = [...ctx.paras];
  paras[2] = "A script rewrote the third paragraph of the guide.";
  assert.match(script(ctx, guide, paras.join("\n\n") + "\n").hookSpecificOutput.additionalContext, /open s1\b/);
  paras[3] = "The same script then rewrote the fourth paragraph.";
  assert.equal(script(ctx, guide, paras.join("\n\n") + "\n"), null);
});

test("stop: a sentence fixed in response to the readers' findings is read once more; a fix of that fix is accepted", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  const guide = path.join(ctx.proj, "docs", "guide.md");
  const paras = [...ctx.paras];
  paras[4] = "The readers check every paragraph which the agent writes for the user.";
  script(ctx, guide, paras.join("\n\n") + "\n");
  assert.equal(hook(ctx, "stop", { stop_hook_active: false }).out.decision, "block");
  // The agent fixes the sentence the readers flagged, then marks the batch as read.
  paras[4] = "The readers check every paragraph that the agent writes for the user.";
  script(ctx, guide, paras.join("\n\n") + "\n");
  es(ctx, ["checked", "s1"]);
  const reread = hook(ctx, "stop", { stop_hook_active: false }).out;
  assert.equal(reread.decision, "block");
  assert.match(fs.readFileSync(reread.reason.match(/- (\S+chunk-1\.md)/)[1], "utf8"), /that the agent writes/);
  // The fix of the fix is accepted without another reading.
  paras[4] = "The readers check each paragraph that the agent writes for the user.";
  script(ctx, guide, paras.join("\n\n") + "\n");
  es(ctx, ["checked", "s1"]);
  assert.equal(hook(ctx, "stop", { stop_hook_active: false }).out, null);
  // A new paragraph unlike any paragraph read before is read as usual.
  paras[12] = "Commit messages get their own check before the commit is made.";
  script(ctx, guide, paras.join("\n\n") + "\n");
  assert.equal(hook(ctx, "stop", { stop_hook_active: false }).out.decision, "block");
});

test("pre-bash: a commit waits until every batch of the session has been marked as read; a push never waits", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  script(ctx, path.join(ctx.proj, "docs", "guide.md"), "A paragraph whose readers have not reported yet.\n");
  assert.equal(hook(ctx, "stop", { stop_hook_active: false }).out.decision, "block");
  const msg = "Guide: a paragraph whose readers have not reported yet";
  es(ctx, ["checked-commit", "s1"], msg);
  const cmd = `git commit -am "${msg}"`;
  const denied = hook(ctx, "pre-bash", { tool_name: "Bash", tool_input: { command: cmd } }).out;
  assert.equal(denied.hookSpecificOutput.permissionDecision, "deny");
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /checked s1 1\b/);
  assert.equal(hook(ctx, "pre-bash", { tool_name: "Bash", tool_input: { command: "git push" } }).out, null);
  es(ctx, ["checked", "s1", "1"]);
  assert.equal(hook(ctx, "pre-bash", { tool_name: "Bash", tool_input: { command: cmd } }).out, null);
});

test("pre-bash: a commit and a push run before the end of the response wait until the English written in the response is read", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  const page = path.join(ctx.proj, "docs", "x.md");
  const text = "This page was written in the response that commits it.\n";
  hook(ctx, "pre-edit", { tool_name: "Write", tool_input: { file_path: page } });
  fs.writeFileSync(page, text);
  hook(ctx, "post-edit", { tool_name: "Write", tool_input: { file_path: page, content: text } });
  const msg = "Docs: a page about the response that commits it";
  const cmd = `git add -A && git commit -m "${msg}" && git push`;
  const denied = hook(ctx, "pre-bash", { tool_name: "Bash", tool_input: { command: cmd } }).out;
  assert.equal(denied.hookSpecificOutput.permissionDecision, "deny");
  const reason = denied.hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /the English written in this response has not been read yet \(batch 1\)/);
  assert.match(reason, /checked s1 1\b/);
  assert.match(reason, /run the commit again\.$/);
  assert.match(fs.readFileSync(reason.match(/\n- (\S+\.md) \(\d+ words\)/)[1], "utf8"), /written in the response that commits it/);
  es(ctx, ["checked", "s1", "1"]);
  es(ctx, ["checked-commit", "s1"], msg);
  assert.equal(hook(ctx, "pre-bash", { tool_name: "Bash", tool_input: { command: cmd } }).out, null);
});

test("pre-edit: another session's unread English is never absorbed", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  const guide = path.join(ctx.proj, "docs", "guide.md");
  script(ctx, guide, "Session one wrote this paragraph and nobody has read it.\n");
  assert.equal(hook(ctx, "stop", { stop_hook_active: false }).out.decision, "block");
  const other = spawnSync(process.execPath, [HOOK, "pre-edit"], {
    input: JSON.stringify({ cwd: ctx.proj, session_id: "s2", tool_name: "Edit", tool_input: { file_path: guide } }),
    env: ctx.env,
    encoding: "utf8",
  });
  assert.equal(other.status, 0);
  assert.match(es(ctx, ["pending", "s1"]), /guide\.md/);
});

test("post-bash: a checkout brings in a teammate's text, which is not sent to the readers", () => {
  const ctx = setup();
  ctx.git("checkout", "-q", "-b", "teammate");
  fs.writeFileSync(path.join(ctx.proj, "docs", "team.md"), "A teammate wrote this page on another branch.\n");
  ctx.git("add", "-A");
  ctx.git("commit", "-q", "-m", "Teammate: a page of their own");
  ctx.git("checkout", "-q", "main");
  hook(ctx, "session-start", { source: "startup" });
  hook(ctx, "pre-bash", { tool_name: "Bash", tool_input: { command: "git checkout teammate" } });
  ctx.git("checkout", "-q", "teammate");
  hook(ctx, "post-bash", { tool_name: "Bash", tool_input: { command: "git checkout teammate" } });
  assert.equal(hook(ctx, "stop", { stop_hook_active: false }).out, null);
});

test("post-bash: a checkout and a script on one command line: the text at HEAD is not read, the script's English is", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  // A teammate commits a paragraph after the session has started, so the session has not recorded it.
  const guide = path.join(ctx.proj, "docs", "guide.md");
  const paras = [...ctx.paras];
  paras[5] = "A teammate committed this paragraph after the session started.";
  const committed = paras.join("\n\n") + "\n";
  fs.writeFileSync(guide, committed);
  ctx.git("commit", "-q", "-am", "Guide: a paragraph from a teammate");
  fs.writeFileSync(guide, committed.replace("teammate committed", "user is still editing"));
  // The checkout restores the committed text, and the script then appends a new paragraph.
  const out = script(ctx, guide, committed + "\nThe script appended this paragraph after the checkout.\n", "git checkout docs && node draft.mjs");
  assert.match(out.hookSpecificOutput.additionalContext, /open s1\b/);
  const text = fs.readFileSync(es(ctx, ["open", "s1"]).match(/- (\S+chunk-1\.md)/)[1], "utf8");
  assert.match(text, /appended this paragraph after the checkout/);
  assert.doesNotMatch(text, /teammate committed|still editing|Paragraph \d+ of the guide/);
});

test("post-bash: a pull in a repository of the user's own under ~/.claude brings in text that is not read", () => {
  const ctx = setup();
  const repo = path.join(ctx.base, "home", ".claude", "skills", "demo");
  const skill = path.join(repo, "SKILL.md");
  const git = (...args) => spawnSync("git", ["-C", repo, ...args], { env: ctx.env, encoding: "utf8" });
  fs.mkdirSync(repo, { recursive: true });
  git("init", "-q");
  fs.writeFileSync(skill, "# Demo\n\nThe skill shows one plain thing.\n");
  git("add", "-A");
  git("commit", "-q", "-m", "Demo: the first version of the skill");
  hook(ctx, "session-start", { source: "startup" });
  // New English text is committed without the plugin's hooks, so the working tree matches HEAD.
  fs.appendFileSync(skill, "\nThe author of the skill added this paragraph upstream.\n");
  git("commit", "-q", "-am", "Demo: a paragraph from the author");
  const command = `git -C ${repo} pull`;
  hook(ctx, "pre-bash", { tool_name: "Bash", tool_input: { command } });
  const t = new Date(Date.now() + 5000 + ++tick * 1000);
  fs.utimesSync(skill, t, t);
  assert.equal(hook(ctx, "post-bash", { tool_name: "Bash", tool_input: { command } }).out, null);
  assert.match(es(ctx, ["open", "s1"]), /Nothing to read/);
});

test("stop: a copied file and files git ignores are not sent to the readers", () => {
  const ctx = setup();
  fs.writeFileSync(path.join(ctx.proj, ".gitignore"), "cache/\n");
  hook(ctx, "session-start", { source: "startup" });
  const guide = path.join(ctx.proj, "docs", "guide.md");
  script(ctx, path.join(ctx.proj, "docs", "guide-copy.md"), fs.readFileSync(guide, "utf8"), "cp docs/guide.md docs/guide-copy.md");
  fs.mkdirSync(path.join(ctx.proj, "cache"), { recursive: true });
  script(ctx, path.join(ctx.proj, "cache", "README.md"), "A tool wrote this cache file and nobody has read it.\n", "npx some-tool");
  assert.equal(hook(ctx, "stop", { stop_hook_active: false }).out, null);
});

test("post-edit and stop: a report that a superpowers subagent writes is not sent to the readers", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  const report = path.join(ctx.proj, ".superpowers", "sdd", "plan-1", "task-4-report.md");
  fs.mkdirSync(path.dirname(report), { recursive: true });
  assert.equal(edit(ctx, report, "The implementer subagent finished task 4 and wrote this report for the reviewer."), null);
  assert.equal(hook(ctx, "stop", { stop_hook_active: false }).out, null);
  assert.match(es(ctx, ["open", "s1"]), /Nothing to read/);
});

test("post-edit: code is read for its comments only", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  const code = "export function collectPending({ sessionId, cwd, cfg, env = process.env, a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p }) {";
  assert.equal(hook(ctx, "post-edit", { tool_name: "Edit", tool_input: { file_path: path.join(ctx.proj, "src.js"), new_string: code } }).out, null);
});

test("stop: an instruction file gets the same check as any other file, two readers in parallel; a change to code alone passes", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  script(ctx, path.join(ctx.proj, "src.js"), "// Reads the configuration of the user.\nconst a = 2;\n");
  assert.equal(hook(ctx, "stop", { stop_hook_active: false }).out, null);
  script(ctx, path.join(ctx.proj, "CLAUDE.md"), "This file now tells the agent where every document of the project is kept.\n");
  const { out } = hook(ctx, "stop", { stop_hook_active: false });
  assert.match(out.reason, /Run 2 engstickler:reader agents in parallel on each of:\n- \S+chunk-1\.md/);
  assert.doesNotMatch(out.reason, /thorough|fast-1/);
});

test("limits.readers: the number of readers is the same for a batch and for a commit message", () => {
  const ctx = setup();
  fs.writeFileSync(path.join(ctx.env.ENGSTICKLER_HOME, "config.json"), JSON.stringify({ language: "ru", limits: { readers: 3 } }));
  hook(ctx, "session-start", { source: "startup" });
  script(ctx, path.join(ctx.proj, "docs", "guide.md"), "A paragraph that three readers read at the same time.\n");
  assert.match(es(ctx, ["open", "s1"]), /Run 3 engstickler:reader agents in parallel on each of:/);
  es(ctx, ["checked", "s1"]);
  const denied = hook(ctx, "pre-bash", { tool_name: "Bash", tool_input: { command: 'git commit -am "Guide: a paragraph that three readers read"' } }).out;
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /Run 3 engstickler:reader agents in parallel on each of:\n- \S+commit-chunk\.md/);
});

test("pre-edit: the text a file had before the agent's first edit is not sent, the agent's text is", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  const guide = path.join(ctx.proj, "docs", "guide.md");
  rewrite(guide, fs.readFileSync(guide, "utf8") + "\nThe user added this paragraph by hand before the session.\n");
  hook(ctx, "pre-edit", { tool_name: "Edit", tool_input: { file_path: guide } });
  fs.appendFileSync(guide, "\nThe agent added this paragraph with the edit tool.\n");
  const { out } = hook(ctx, "stop", { stop_hook_active: false });
  const text = fs.readFileSync(out.reason.match(/- (\S+chunk-1\.md)/)[1], "utf8");
  assert.match(text, /The agent added this paragraph/);
  assert.doesNotMatch(text, /The user added this paragraph/);
});

test("pre-edit and stop: a new file outside the project is read whole", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  const other = path.join(ctx.base, "other", "notes.md");
  hook(ctx, "pre-edit", { tool_name: "Write", tool_input: { file_path: other } });
  fs.mkdirSync(path.dirname(other), { recursive: true });
  fs.writeFileSync(other, "These notes were written in this session by the agent.\n");
  const { out } = hook(ctx, "stop", { stop_hook_active: false });
  assert.match(fs.readFileSync(out.reason.match(/- (\S+chunk-1\.md)/)[1], "utf8"), /written in this session/);
});

test("skipDirs: a file in a folder it names is never checked, whether the agent edits it or a command changes it; a file elsewhere still is", () => {
  const ctx = setup();
  const config = { language: "ru", skipDirs: ["~/AppData/Local/Temp/claude", path.join(ctx.proj, "notes")] };
  fs.writeFileSync(path.join(ctx.env.ENGSTICKLER_HOME, "config.json"), JSON.stringify(config));
  hook(ctx, "session-start", { source: "startup" });
  const content = "// The tests run at a push, and the agent wrote this comment in this session.\nconst a = 1;\n";
  // A scratch script, written with the edit tools outside any project.
  const scratch = path.join(ctx.base, "home", "AppData", "Local", "Temp", "claude", "id", "session", "scratchpad", "fix.mjs");
  hook(ctx, "pre-edit", { tool_name: "Write", tool_input: { file_path: scratch } });
  fs.mkdirSync(path.dirname(scratch), { recursive: true });
  fs.writeFileSync(scratch, content);
  assert.equal(hook(ctx, "post-edit", { tool_name: "Write", tool_input: { file_path: scratch, content } }).out, null);
  // A note inside the project, changed by a command the agent runs.
  fs.mkdirSync(path.join(ctx.proj, "notes"), { recursive: true });
  script(ctx, path.join(ctx.proj, "notes", "plan.md"), "The agent's plan, which only agents read, was written by a script.\n");
  assert.equal(hook(ctx, "stop", { stop_hook_active: false }).out, null);
  assert.match(es(ctx, ["pending", "s1"]), /Nothing unread/);
  // The same text in a file outside those folders is checked as before.
  const other = path.join(ctx.base, "other", "fix.mjs");
  assert.match(hook(ctx, "post-edit", { tool_name: "Write", tool_input: { file_path: other, content } }).out.hookSpecificOutput.additionalContext, /"at a push"/);
  hook(ctx, "pre-edit", { tool_name: "Write", tool_input: { file_path: other } });
  fs.mkdirSync(path.dirname(other), { recursive: true });
  fs.writeFileSync(other, content);
  const text = fs.readFileSync(hook(ctx, "stop", { stop_hook_active: false }).out.reason.match(/- (\S+chunk-1\.md)/)[1], "utf8");
  assert.match(text, /other[\\/]fix\.mjs/);
  assert.doesNotMatch(text, /scratchpad|plan\.md/);
});

test("post-edit: a known calque and a long sentence come back to the agent at once", () => {
  const ctx = setup();
  const { out } = hook(ctx, "post-edit", {
    tool_name: "Edit",
    tool_input: { file_path: path.join(ctx.proj, "docs", "guide.md"), new_string: "The tests run at a push." },
  });
  assert.match(out.hookSpecificOutput.additionalContext, /"at a push"/);
  assert.equal(hook(ctx, "post-edit", { tool_name: "Edit", tool_input: { file_path: path.join(ctx.proj, "x.png"), new_string: "at a push" } }).out, null);
});

test("pre-bash: an unread commit message is denied, then allowed once marked", () => {
  const ctx = setup();
  const cmd = 'git commit -m "Guide: the readers check every paragraph the agent writes"';
  const { out } = hook(ctx, "pre-bash", { tool_name: "Bash", tool_input: { command: cmd } });
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  es(ctx, ["checked-commit", "s1"], "Guide: the readers check every paragraph the agent writes");
  assert.equal(hook(ctx, "pre-bash", { tool_name: "Bash", tool_input: { command: cmd } }).out, null);
  assert.equal(hook(ctx, "pre-bash", { tool_name: "Bash", tool_input: { command: "git status" } }).out, null);
  // A push in the same command line as a commit whose message has been read is not held back either.
  assert.equal(hook(ctx, "pre-bash", { tool_name: "Bash", tool_input: { command: `${cmd} && git push` } }).out, null);
});

test("pre-bash: a push is never held back, even when its commits carry English that nobody has read", () => {
  const ctx = setup();
  const remote = path.join(ctx.base, "remote.git");
  spawnSync("git", ["init", "-q", "--bare", remote], { env: ctx.env });
  ctx.git("remote", "add", "origin", remote);
  ctx.git("push", "-q", "-u", "origin", "main");
  hook(ctx, "session-start", { source: "startup" });
  const paras = [...ctx.paras];
  paras[3] = "Paragraph three now says something that no reader has read.";
  fs.writeFileSync(path.join(ctx.proj, "docs", "guide.md"), paras.join("\n\n") + "\n");
  ctx.git("commit", "-q", "-am", "Guide: a paragraph that no reader has read");
  for (const command of ["git push", "git push origin main", "git push --all"]) {
    assert.equal(hook(ctx, "pre-bash", { tool_name: "Bash", tool_input: { command } }).out, null, command);
  }
  assert.equal(fs.existsSync(path.join(ctx.env.ENGSTICKLER_HOME, "sessions", "s1", "push-chunks")), false);
});

test("terms: a chunk and a commit chunk carry only the rows of the terms they use, and no reader is given a term file", () => {
  const ctx = setup();
  const terms = path.join(ctx.base, "home", ".claude", "terms.md");
  fs.writeFileSync(terms, "| Term | Rendering |\n|---|---|\n| batch | the rendering of batch |\n| reader | the rendering of reader |\n");
  fs.writeFileSync(path.join(ctx.env.ENGSTICKLER_HOME, "config.json"), JSON.stringify({ language: "ru", terms: ["~/.claude/terms.md"] }));
  hook(ctx, "session-start", { source: "startup" });
  script(ctx, path.join(ctx.proj, "docs", "guide.md"), "Each batch is read in the background.\n");
  const out = es(ctx, ["open", "s1"]);
  assert.doesNotMatch(out, /terms\.md|term file/);
  const text = fs.readFileSync(out.match(/- (\S+chunk-1\.md)/)[1], "utf8");
  assert.ok(text.startsWith("## Terms\n\n| Term | Rendering |\n|---|---|\n| batch | the rendering of batch |\n\n### "), text);
  assert.doesNotMatch(text, /rendering of reader/);
  es(ctx, ["checked", "s1"]);
  const denied = hook(ctx, "pre-bash", { tool_name: "Bash", tool_input: { command: 'git commit -am "Guide: every batch is read once"' } }).out;
  const reason = denied.hookSpecificOutput.permissionDecisionReason;
  assert.doesNotMatch(reason, /terms\.md|term file/);
  const commitChunk = fs.readFileSync(reason.match(/- (\S+commit-chunk\.md)/)[1], "utf8");
  assert.ok(commitChunk.startsWith("## Terms\n\n| Term | Rendering |\n|---|---|\n| batch | the rendering of batch |\n\n### commit message · message\n"), commitChunk);
});

test("writes: a command never claims the write of a file that another session edited while the command ran; a write by its own command is its own", () => {
  const ctx = setup();
  const rules = path.join(ctx.base, "home", ".claude", "skills", "vt", "rules.md");
  fs.mkdirSync(path.dirname(rules), { recursive: true });
  fs.writeFileSync(rules, "# Rules\n\nThe first rule says one plain thing.\n");
  const as = (sid, event, input) => hook(ctx, event, { session_id: sid, ...input });
  as("A", "session-start", { source: "startup" });
  as("B", "session-start", { source: "startup" });
  // Session B starts a command, and session A edits one of the user's files with the edit tools while it runs.
  as("B", "pre-bash", { tool_name: "Bash", tool_input: { command: "npm run build" } });
  as("A", "pre-edit", { tool_name: "Edit", tool_input: { file_path: rules } });
  fs.appendFileSync(rules, "\nSession A added this rule with the edit tool.\n");
  as("A", "post-edit", { tool_name: "Edit", tool_input: { file_path: rules, new_string: "Session A added this rule with the edit tool." } });
  assert.equal(as("B", "post-bash", { tool_name: "Bash", tool_input: { command: "npm run build" } }).out, null);
  assert.match(es(ctx, ["open", "B"]), /Nothing to read/);
  const a = es(ctx, ["open", "A"]);
  assert.match(fs.readFileSync(a.match(/- (\S+chunk-1\.md)/)[1], "utf8"), /Session A added this rule/);
  es(ctx, ["checked", "A"]);
  // A later command that session B runs rewrites the same file: that write is B's.
  as("B", "pre-bash", { tool_name: "Bash", tool_input: { command: "node fix.mjs" } });
  rewrite(rules, fs.readFileSync(rules, "utf8") + "\nThe script of session B added this rule.\n");
  assert.match(as("B", "post-bash", { tool_name: "Bash", tool_input: { command: "node fix.mjs" } }).out.hookSpecificOutput.additionalContext, /open B\b/);
  const b = fs.readFileSync(es(ctx, ["open", "B"]).match(/- (\S+chunk-1\.md)/)[1], "utf8");
  assert.match(b, /The script of session B added this rule/);
  assert.doesNotMatch(b, /Session A added this rule/);
});

test("es log and warnings: a logged error is in the next session's procedure", () => {
  const ctx = setup();
  es(ctx, ["log"], JSON.stringify([{ phrase: "stands in", correction: "is in", kind: "calque", file: "docs/guide.md", check: "fast" }]));
  assert.match(es(ctx, ["warnings"]), /"stands in" → "is in"/);
  const { out } = hook(ctx, "session-start", { source: "startup" });
  assert.match(out.hookSpecificOutput.additionalContext, /"stands in" → "is in"/);
});
