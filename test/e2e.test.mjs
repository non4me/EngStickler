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

// What the hook before a shell command says about it: the reason why a commit waits, or null when it may run.
function gateOf(ctx, command, { session = "s1", cwd = ctx.proj } = {}) {
  const { out } = hook(ctx, "pre-bash", { session_id: session, cwd, tool_name: "Bash", tool_input: { command } });
  return out?.hookSpecificOutput?.permissionDecisionReason ?? null;
}

// The chunk files that a reason names, with the text of each.
const chunksOf = (reason) => [...reason.matchAll(/^- (\S+\.md) \(\d+ words\)$/gm)].map((m) => ({ file: m[1], text: fs.readFileSync(m[1], "utf8") }));

// Marks the batch that a reason opened as read, with the command that the reason gives.
function markRead(ctx, reason) {
  const [, root, n] = reason.match(/checked '([^']+)' (\d+)/);
  return es(ctx, ["checked", root, n]);
}

const guidePath = (ctx) => path.join(ctx.proj, "docs", "guide.md");
const withParagraph = (ctx, i, text) => ctx.paras.map((p, k) => (k === i ? text : p)).join("\n\n") + "\n";

test("no language set: the session start says how to set one, and no commit waits", () => {
  const ctx = setup({ language: null });
  const { out } = hook(ctx, "session-start", { source: "startup" });
  assert.match(out.hookSpecificOutput.additionalContext, /no language is set/);
  rewrite(guidePath(ctx), "A paragraph nobody reads, since no language is set.\n");
  assert.equal(gateOf(ctx, 'git commit -am "Rewrite the guide"'), null);
});

test("session start: the procedure runs the readers in the foreground when a commit waits, and logs the errors", () => {
  const ctx = setup();
  const text = hook(ctx, "session-start", { source: "startup" }).out.hookSpecificOutput.additionalContext;
  assert.match(text, /engstickler:reader/);
  assert.match(text, /Russian/);
  assert.match(text, /in the foreground/);
  assert.match(text, /es\.mjs' log/);
  assert.doesNotMatch(text, /background|es\.mjs" open|checked-commit/);
});

test("session start: when ~/.claude is a repository of its own, the agent is told to commit there and which files wait", () => {
  const ctx = setup();
  const text = () => hook(ctx, "session-start", { source: "startup" }).out.hookSpecificOutput.additionalContext;
  assert.doesNotMatch(text(), /is a git repository/);
  const home = path.join(ctx.base, "home", ".claude");
  const git = (...args) => spawnSync("git", ["-C", home, ...args], { env: ctx.env, encoding: "utf8" });
  git("init", "-q");
  fs.writeFileSync(path.join(home, "CLAUDE.md"), "The user's own instructions for every project.\n");
  git("add", "-A");
  git("commit", "-q", "-m", "Track the instructions");
  assert.match(text(), /\.claude is a git repository\. After you change a file in it/);
  assert.match(text(), /has no remote, so there is nothing to push/);
  assert.doesNotMatch(text(), /not committed/);
  fs.appendFileSync(path.join(home, "CLAUDE.md"), "A rule added without a commit.\n");
  fs.mkdirSync(path.join(home, "skills"));
  fs.writeFileSync(path.join(home, "skills", "new.md"), "A new skill.\n");
  const waiting = text();
  assert.match(waiting, /These files in it have changes that are not committed\. Commit them: CLAUDE\.md, skills\/new\.md/);
  git("remote", "add", "origin", "https://example.com/claude.git");
  assert.doesNotMatch(text(), /nothing to push/);
});

test("hooks of an earlier version: an edit, a command's end and the end of a response do nothing", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  rewrite(guidePath(ctx), withParagraph(ctx, 3, "Paragraph three now says something new about the tool."));
  for (const event of ["pre-edit", "post-edit", "post-bash", "stop"]) assert.equal(hook(ctx, event, { tool_input: { file_path: guidePath(ctx), command: "ls" } }).out, null);
});

test("commit: a changed paragraph and the message wait for the readers; once the batch is marked as read the commit runs", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  rewrite(guidePath(ctx), withParagraph(ctx, 7, "Paragraph seven now explains how the readers check the English."));
  ctx.git("add", "docs/guide.md");
  const reason = gateOf(ctx, 'git commit -m "Explain in the guide how the readers check the English"');
  assert.match(reason, /batch 1/);
  assert.match(reason, /Run 2 engstickler:reader agents in parallel on each of:\n- \S+documents\S+chunk-1\.md/);
  assert.match(reason, /Run one engstickler:reader on each of:\n- \S+other\S+chunk-1\.md/);
  assert.match(reason, /If you are a subagent, leave this commit to the main agent/);
  const [documents, other] = chunksOf(reason);
  assert.match(documents.text, /Paragraph seven now explains/);
  assert.doesNotMatch(documents.text, /Paragraph 6 of the guide/);
  assert.match(other.text, /### commit message · line 1\n\nExplain in the guide how the readers check the English/);
  assert.match(markRead(ctx, reason), /the batch is marked as read/);
  assert.equal(fs.existsSync(documents.file), false);
  assert.equal(gateOf(ctx, 'git commit -m "Explain in the guide how the readers check the English"'), null);
});

test("commit: a commit that changes no document runs at once, and its message is not read", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  rewrite(path.join(ctx.proj, "src.js"), "// Reads the configuration of the user.\nconst a = 2;\n");
  ctx.git("add", "src.js");
  assert.equal(gateOf(ctx, 'git commit -m "Change the value that the module starts with"'), null);
});

test("commit: a document that changed is read even when the commit does not include it; a push and other commands never wait", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  rewrite(guidePath(ctx), withParagraph(ctx, 2, "Paragraph two is a draft that the commit leaves out."));
  rewrite(path.join(ctx.proj, "src.js"), "// Reads the configuration of the user.\nconst a = 2;\n");
  assert.equal(gateOf(ctx, "git push"), null);
  assert.equal(gateOf(ctx, "git status && npm test"), null);
  ctx.git("add", "src.js");
  const reason = gateOf(ctx, 'git commit -m "Change the value that the module starts with"');
  assert.match(chunksOf(reason)[0].text, /Paragraph two is a draft/);
  assert.equal(gateOf(ctx, "git push origin main"), null);
});

test("commit: a sentence fixed after the readers' findings is read once more by one reader; a fix of that fix is accepted", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  rewrite(guidePath(ctx), withParagraph(ctx, 7, "Paragraph seven now explains how the readers check the English."));
  ctx.git("add", "docs/guide.md");
  const message = 'git commit -m "Explain in the guide how the readers check the English"';
  markRead(ctx, gateOf(ctx, message));
  rewrite(guidePath(ctx), withParagraph(ctx, 7, "Paragraph seven now explains how the readers check English text."));
  ctx.git("add", "docs/guide.md");
  const second = gateOf(ctx, message);
  assert.match(second, /batch 2/);
  assert.match(second, /Run one engstickler:reader on each of:\n- \S+fixes\S+chunk-1\.md/);
  assert.doesNotMatch(second, /documents|other/);
  assert.match(chunksOf(second)[0].text, /check English text/);
  markRead(ctx, second);
  rewrite(guidePath(ctx), withParagraph(ctx, 7, "Paragraph seven now explains how the readers check the English text."));
  ctx.git("add", "docs/guide.md");
  assert.equal(gateOf(ctx, message), null);
});

test("commit: a fix that the commit would leave unstaged holds it; a command that stages the fix lets it go on", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  rewrite(guidePath(ctx), withParagraph(ctx, 7, "Paragraph seven now explains how the readers check the English."));
  ctx.git("add", "docs/guide.md");
  const message = 'git commit -m "Explain in the guide how the readers check the English"';
  markRead(ctx, gateOf(ctx, message));
  rewrite(guidePath(ctx), withParagraph(ctx, 7, "Paragraph seven now explains how the readers check English text."));
  const unstaged = gateOf(ctx, message);
  assert.match(unstaged, /fixes are not staged/);
  assert.match(unstaged, /^- docs\/guide\.md$/m);
  assert.match(gateOf(ctx, `git add docs/guide.md && ${message}`), /batch 2/);
});

test("commit: documentation comments of the files that the commit includes are read; other comments and other files are not", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  rewrite(path.join(ctx.proj, "src.js"), "/** Returns the configuration that the user wrote to the file. */\n// A short remark about the line below it.\nconst a = 2;\n");
  rewrite(path.join(ctx.proj, "other.js"), "/** Describes a module that the commit does not include at all. */\n");
  ctx.git("add", "src.js");
  const reason = gateOf(ctx, 'git commit -m "Describe what the module returns"');
  const text = chunksOf(reason).map((c) => c.text).join("\n");
  assert.match(text, /Returns the configuration that the user wrote/);
  assert.match(text, /Describe what the module returns/);
  assert.doesNotMatch(text, /A short remark|does not include at all/);
  assert.match(reason, /Run one engstickler:reader on each of/);
  assert.doesNotMatch(reason, /Run 2/);
});

test("commit: a documentation comment that the file already has at HEAD is not read; one that the commit adds is", () => {
  const ctx = setup();
  rewrite(path.join(ctx.proj, "old.js"), "/** Returns the sum of the two numbers that the caller gives. */\nconst add = (a, b) => a + b;\n");
  ctx.git("add", "old.js");
  ctx.git("commit", "-qm", "Add the module before EngStickler sees the repository");
  hook(ctx, "session-start", { source: "startup" });
  fs.appendFileSync(path.join(ctx.proj, "old.js"), "const sub = (a, b) => a - b;\n");
  ctx.git("add", "old.js");
  assert.equal(gateOf(ctx, 'git commit -m "Subtract one number from another"'), null);
  ctx.git("commit", "-qm", "Subtract one number from another");
  fs.appendFileSync(path.join(ctx.proj, "old.js"), "/** Returns the product of the two numbers that the caller gives. */\nconst mul = (a, b) => a * b;\n");
  ctx.git("add", "old.js");
  const text = chunksOf(gateOf(ctx, 'git commit -m "Multiply two numbers"')).map((c) => c.text).join("\n");
  assert.match(text, /Returns the product/);
  assert.doesNotMatch(text, /Returns the sum/);
});

test("commit: text committed on another branch is never read, and a branch switch reads nothing", () => {
  const ctx = setup();
  ctx.git("checkout", "-q", "-b", "side");
  rewrite(guidePath(ctx), withParagraph(ctx, 4, "Paragraph four was rewritten on the side branch before the session."));
  ctx.git("commit", "-qam", "Rewrite paragraph four");
  ctx.git("checkout", "-q", "main");
  hook(ctx, "session-start", { source: "startup" });
  ctx.git("checkout", "-q", "side");
  rewrite(path.join(ctx.proj, "src.js"), "// Reads the configuration of the user.\nconst a = 2;\n");
  ctx.git("add", "src.js");
  assert.equal(gateOf(ctx, 'git commit -m "Change the value that the module starts with"'), null);
});

test("commit: a teammate's commit is never read; a commit that the user made without the agent is read at the next commit", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  rewrite(path.join(ctx.proj, "src.js"), "// Reads the configuration of the user.\nconst a = 2;\n");
  ctx.git("add", "src.js");
  assert.equal(gateOf(ctx, 'git commit -m "Change the value"'), null);
  ctx.git("commit", "-qm", "Change the value");
  rewrite(guidePath(ctx), withParagraph(ctx, 5, "A teammate wrote paragraph five in a commit of their own."));
  ctx.git("-c", "user.email=mate@example.com", "commit", "-qam", "A teammate's change");
  fs.appendFileSync(guidePath(ctx), "\nThe user added this paragraph by hand and committed it.\n");
  ctx.git("commit", "-qam", "The user's own change");
  rewrite(path.join(ctx.proj, "src.js"), "// Reads the configuration of the user.\nconst a = 3;\n");
  ctx.git("add", "src.js");
  const text = chunksOf(gateOf(ctx, 'git commit -m "Change the value again"')).map((c) => c.text).join("\n");
  assert.match(text, /The user added this paragraph by hand/);
  assert.doesNotMatch(text, /A teammate wrote paragraph five/);
});

test("commit: another session's open batch holds this session's commit until the batch is marked as read or abandoned", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  rewrite(guidePath(ctx), withParagraph(ctx, 7, "Paragraph seven now explains how the readers check the English."));
  ctx.git("add", "docs/guide.md");
  const message = 'git commit -m "Explain in the guide how the readers check the English"';
  assert.match(gateOf(ctx, message), /batch 1/);
  assert.match(gateOf(ctx, message), /batch 1 has not been marked as read/);
  assert.match(gateOf(ctx, message, { session: "s2" }), /another session's readers are reading batch 1/);
  const dir = path.join(ctx.env.ENGSTICKLER_HOME, "projects");
  const file = path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith(".json")));
  const journal = JSON.parse(fs.readFileSync(file, "utf8"));
  journal.batch.openedAt -= 3 * 3600 * 1000;
  fs.writeFileSync(file, JSON.stringify(journal));
  const reason = gateOf(ctx, message, { session: "s2" });
  assert.match(reason, /batch 2/);
  assert.match(chunksOf(reason)[0].text, /Paragraph seven now explains/);
});

test("commit: a message that the hook cannot read holds the commit until it is given in a file", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  assert.match(gateOf(ctx, "git commit -F missing-message.txt"), /git commit -F <file>/);
});

test("commit: in a new repository with no commits, a short README is read at the first commit", () => {
  const ctx = setup();
  const fresh = path.join(ctx.base, "fresh");
  fs.mkdirSync(fresh);
  spawnSync("git", ["-C", fresh, "init", "-q"], { env: ctx.env });
  fs.writeFileSync(path.join(fresh, "README.md"), "A new project, with a short README that the agent wrote.\n");
  hook(ctx, "session-start", { source: "startup", cwd: fresh });
  spawnSync("git", ["-C", fresh, "add", "-A"], { env: ctx.env });
  const reason = gateOf(ctx, 'git commit -m "Start the project with a README"', { cwd: fresh });
  assert.match(chunksOf(reason)[0].text, /A new project, with a short README/);
});

test("commit: a repository whose path a shell would expand gets a command quoted for the agent's shell", () => {
  const ctx = setup();
  const odd = path.join(ctx.base, "it's $(touch pwned)");
  fs.mkdirSync(odd);
  const git = (...args) => spawnSync("git", ["-C", odd, ...args], { env: ctx.env, encoding: "utf8" });
  git("init", "-q");
  fs.writeFileSync(path.join(odd, "README.md"), "A project in a folder with an unusual name.\n");
  git("add", "-A");
  git("commit", "-qm", "Start");
  hook(ctx, "session-start", { source: "startup", cwd: odd });
  fs.appendFileSync(path.join(odd, "README.md"), "\nA paragraph that the agent added to the README.\n");
  git("add", "-A");
  const reason = gateOf(ctx, 'git commit -m "Add a paragraph"', { cwd: odd });
  const command = reason.match(/^Then mark the batch as read with: (.*)$/m)[1];
  assert.ok(command.includes(`'${odd.replace(/'/g, "'\\''")}'`), command);
  // Bash runs the command as the agent would, and expands nothing in the path.
  const r = spawnSync("bash", ["-c", command], { cwd: odd, env: ctx.env, encoding: "utf8" });
  if (r.error) es(ctx, ["checked", odd, command.match(/(\d+)$/)[1]]);
  else assert.match(r.stdout, /the batch is marked as read/, r.stderr);
  assert.equal(fs.existsSync(path.join(odd, "pwned")), false);
  assert.equal(gateOf(ctx, 'git commit -m "Add a paragraph"', { cwd: odd }), null);
  // es.mjs does not know the agent's shell, so its command comes in a form for each shell.
  const out = spawnSync(process.execPath, [ES, "check", path.join(odd, "README.md")], { cwd: odd, env: ctx.env, encoding: "utf8" }).stdout;
  assert.match(out, /^- in bash: node '.+' checked '.+it'\\''s \$\(touch pwned\)' \d+$/m);
  assert.match(out, /^- in PowerShell: node '.+' checked '.+it''s \$\(touch pwned\)' \d+$/m);
});

test("commit: the documents of a repository in ~/.claude are read by one reader", () => {
  const ctx = setup();
  const claude = path.join(ctx.base, "home", ".claude");
  const git = (...args) => spawnSync("git", ["-C", claude, ...args], { env: ctx.env, encoding: "utf8" });
  git("init", "-q");
  fs.writeFileSync(path.join(claude, "CLAUDE.md"), "The user's rules for every project.\n");
  git("add", "-A");
  git("commit", "-qm", "The user's rules");
  hook(ctx, "session-start", { source: "startup" });
  fs.appendFileSync(path.join(claude, "CLAUDE.md"), "\nA new rule that the agent added for the user.\n");
  git("add", "-A");
  const reason = gateOf(ctx, 'git commit -m "Add a rule"', { cwd: claude });
  assert.match(reason, /Run one engstickler:reader on each of:\n- \S+documents/);
  assert.doesNotMatch(reason, /Run 2/);
  assert.match(chunksOf(reason)[0].text, /A new rule that the agent added/);
});

test("commit: the instant check of calques and long sentences comes with the readers' instructions", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  const long = Array.from({ length: 30 }, (_, i) => `word${i}`).join(" ") + " and the end of the sentence.";
  rewrite(guidePath(ctx), withParagraph(ctx, 1, long));
  ctx.git("add", "docs/guide.md");
  assert.match(gateOf(ctx, 'git commit -m "Lengthen a paragraph"'), /EngStickler: instant check of docs\/guide\.md[\s\S]*a sentence of \d+ words/);
});

test("limits: the readers of documents, of other text and of fixes come from the configuration", () => {
  const ctx = setup();
  fs.writeFileSync(path.join(ctx.env.ENGSTICKLER_HOME, "config.json"), JSON.stringify({ language: "ru", limits: { readers: 3, otherReaders: 2 } }));
  hook(ctx, "session-start", { source: "startup" });
  rewrite(guidePath(ctx), withParagraph(ctx, 7, "Paragraph seven now explains how the readers check the English."));
  ctx.git("add", "docs/guide.md");
  const reason = gateOf(ctx, 'git commit -m "Explain in the guide how the readers check the English"');
  assert.match(reason, /Run 3 engstickler:reader agents in parallel on each of:\n- \S+documents/);
  assert.match(reason, /Run 2 engstickler:reader agents in parallel on each of:\n- \S+other/);
});

test("terms: each chunk carries only the rows of the terms that it uses, and no reader is given a term file", () => {
  const ctx = setup();
  const terms = path.join(ctx.base, "home", ".claude", "terms.md");
  fs.writeFileSync(terms, "| Term | Rendering |\n|---|---|\n| batch | the rendering of batch |\n| reader | the rendering of reader |\n");
  fs.writeFileSync(path.join(ctx.env.ENGSTICKLER_HOME, "config.json"), JSON.stringify({ language: "ru", terms: ["~/.claude/terms.md"] }));
  hook(ctx, "session-start", { source: "startup" });
  rewrite(guidePath(ctx), withParagraph(ctx, 7, "Each batch is read when the agent commits."));
  ctx.git("add", "docs/guide.md");
  const reason = gateOf(ctx, 'git commit -m "Guide: every batch is read once"');
  assert.doesNotMatch(reason, /terms\.md|term file/);
  for (const { text } of chunksOf(reason)) {
    assert.ok(text.startsWith("## Terms\n\n| Term | Rendering |\n|---|---|\n| batch | the rendering of batch |\n\n### "), text);
    assert.doesNotMatch(text, /rendering of reader/);
  }
});

test("es pending, registry and check: what is unread, the registry of significant documents, and a reading on request", () => {
  const ctx = setup();
  hook(ctx, "session-start", { source: "startup" });
  assert.match(es(ctx, ["pending"]), /No significant document has an unread passage/);
  rewrite(guidePath(ctx), withParagraph(ctx, 7, "Paragraph seven now explains how the readers check the English."));
  assert.match(es(ctx, ["pending"]), /docs\/guide\.md: 1 unread passage/);
  assert.match(es(ctx, ["registry"]), /^CLAUDE\.md\tgit, instruction\t/m);
  const out = es(ctx, ["check", "CLAUDE.md"]);
  assert.match(out, /batch 1 holds the English of the named files/);
  assert.match(chunksOf(out)[0].text, /This file tells the agent how the project is organised/);
});

test("es log and warnings: a logged error is in the next session's procedure", () => {
  const ctx = setup();
  es(ctx, ["log"], JSON.stringify([{ phrase: "stands in", correction: "is in", kind: "calque", file: "docs/guide.md", check: "commit" }]));
  assert.match(es(ctx, ["warnings"]), /"stands in" → "is in"/);
  const { out } = hook(ctx, "session-start", { source: "startup" });
  assert.match(out.hookSpecificOutput.additionalContext, /"stands in" → "is in"/);
});
