// Unit tests: each module on its own, with no hook process and no model.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { globToRegExp, walk } from "../lib/glob.mjs";
import { DEFAULTS } from "../lib/config.mjs";
import { isEnglishProse, passages, changedPassages, useLanguage } from "../lib/extract.mjs";
import { loadCalques, instantFindings } from "../lib/instant.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "es-unit-"));
const put = (root, rel, text = "x") => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

// Task 1: globs and the configuration

test("globToRegExp: ** spans any depth, * stays in a segment, braces give alternatives", () => {
  const md = globToRegExp("**/*.md");
  assert.ok(md.test("a/b/c.md"));
  assert.ok(md.test("c.md"));
  assert.ok(!md.test("c.mdx"));
  const code = globToRegExp("**/*.{ts,js}");
  assert.ok(code.test("src/a.ts") && code.test("a.js") && !code.test("a.py"));
  assert.ok(!globToRegExp("specs/*.json").test("specs/a/b.json"));
  assert.ok(globToRegExp("**/node_modules/**").test("x/node_modules/y/z.md"));
});

test("walk: finds what the globs name, prunes excluded and unreachable folders", () => {
  const root = tmp();
  put(root, "docs/a.md");
  put(root, "node_modules/x.md");
  put(root, "projects/p/memory/m.md");
  put(root, "projects/p/transcripts/t.md");
  const found = walk(root, ["**/*.md"], ["**/node_modules/**"]).map((p) => path.relative(root, p).replace(/\\/g, "/"));
  assert.ok(found.includes("docs/a.md"));
  assert.ok(!found.includes("node_modules/x.md"));
  const mem = walk(root, ["projects/*/memory/**/*.md"]).map((p) => path.relative(root, p).replace(/\\/g, "/"));
  assert.deepEqual(mem, ["projects/p/memory/m.md"]);
});

test("docs globs: reports of the superpowers skill's subagents, node_modules and fixtures are left out at any depth", () => {
  const root = tmp();
  spawnSync("git", ["-C", root, "init", "-q"]);
  for (const rel of [
    ".superpowers/sdd/plan-2026-12-13/task-4-report.md",
    "packages/app/.superpowers/sdd/plan-1/task-4-review.md",
    "node_modules/p/README.md",
    "test/fixtures/env/CLAUDE.md",
    "docs/superpowers/guide.md",
    "_promo/articles/a.md",
  ])
    put(root, rel, "Some English text for the test.");
  const env = { ENGSTICKLER_HOME: tmp(), ENGSTICKLER_USER_HOME: tmp() };
  // A folder named superpowers, without the leading dot, stays in scope.
  assert.deepEqual([...significantDocuments(root, DEFAULTS, env).keys()].sort(), ["_promo/articles/a.md", "docs/superpowers/guide.md"]);
});

// Task 3: English passages

test("isEnglishProse: English sentences yes; Russian, code and short labels no", () => {
  assert.ok(isEnglishProse("A rule is approved by one of its owners."));
  assert.ok(!isEnglishProse("Правило одобряет один из его ответственных."));
  assert.ok(!isEnglishProse("npm run build"));
  assert.ok(!isEnglishProse("`const x = foo(bar)` https://example.com/a/b"));
});

test("isEnglishProse: an email address, a sid, a hex digest and a UUID are not English, with a language or with none", () => {
  const identifiers = [
    "vladimir.troyanenko@gmail.com",
    "s-x3pq7hdk2fwm9ta",
    "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    "123e4567-e89b-12d3-a456-426614174000",
  ];
  try {
    // "ru" has no list of its function words, while "cs" has one, so each language takes its own path.
    for (const code of [null, "ru", "cs"]) {
      useLanguage(code);
      for (const s of identifiers) assert.ok(!isEnglishProse(s), `${code}: "${s}" taken for English`);
      assert.ok(isEnglishProse("A rule is approved by one of its owners."), `${code}: an English sentence not taken for English`);
    }
  } finally {
    useLanguage(null);
  }
});

test("isEnglishProse: short English with no function word is English if the language has no list of its function words", () => {
  const short = ["README: update install steps", "## Pre-push check removed entirely", "| Commit message | checked separately | two readers |"];
  try {
    for (const code of [null, "ru"]) {
      useLanguage(code);
      for (const s of short) assert.ok(isEnglishProse(s), `${code}: "${s}" not taken for English`);
    }
    // A language with a list keeps its rule: an English passage contains more English function words than function words of that language.
    useLanguage("de");
    for (const s of short) assert.ok(!isEnglishProse(s), `de: "${s}" taken for English`);
  } finally {
    useLanguage(null);
  }
});

test("passages: one changed paragraph of a large Markdown file is the only change", () => {
  const paras = Array.from({ length: 300 }, (_, i) => `Paragraph number ${i} says something plain about the system.`);
  const before = paras.join("\n\n");
  paras[150] = "Paragraph one hundred and fifty now says something new about the checks.";
  const changed = changedPassages(before, paras.join("\n\n"), "markdown");
  assert.equal(changed.length, 1);
  assert.match(changed[0].text, /one hundred and fifty/);
  assert.equal(changed[0].where, "line 301");
});

test("passages: Markdown lists and table rows are separate, fenced code is skipped", () => {
  const md = [
    "# Title of the page here",
    "",
    "- The first item says one thing.",
    "- The second item says another thing.",
    "",
    "```",
    "this code block has many plain words in it",
    "```",
    "",
    "| The cell holds a sentence here | and another |",
  ].join("\n");
  const texts = passages(md, "markdown").map((p) => p.text);
  assert.ok(texts.includes("- The first item says one thing."));
  assert.ok(texts.includes("- The second item says another thing."));
  assert.ok(!texts.some((t) => t.includes("code block")));
  assert.ok(texts.some((t) => t.startsWith("| The cell")));
});

test("passages: JSON gives English strings only, by JSON pointer", () => {
  const json = JSON.stringify({ nodes: [{ text: "A rule is approved by its owner.", ruText: "Правило одобряет его ответственный.", sid: "s-abc" }] });
  assert.deepEqual(passages(json, "json"), [{ where: "/nodes/0/text", text: "A rule is approved by its owner." }]);
});

test("passages: code gives its comments, not its code; broken JSON falls back to text", () => {
  const ts = [
    "// Reads the configuration from the user's folder.",
    "const value = readTheConfigurationFromTheFolder(path);",
    "/* Returns the merged settings of the user. */",
  ].join("\n");
  assert.deepEqual(
    passages(ts, "code").map((p) => p.text),
    ["Reads the configuration from the user's folder.", "Returns the merged settings of the user."],
  );
  assert.equal(passages("{ not json, but a sentence of plain words here", "json").length, 1);
});

// Task 2: the languages, their calque lists and the instant check

import { LANGUAGES_DIR, languageFile, listLanguages, languageInfo } from "../lib/languages.mjs";

const readIf = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);

const calqueHits = (text, calques) => instantFindings(text, { calques, sentenceWords: 1000, article: false }).filter((f) => f.type === "calque");
const clean = fs.readdirSync(new URL("clean/", import.meta.url)).map((f) => [f, fs.readFileSync(new URL(`clean/${f}`, import.meta.url), "utf8")]);

test("languages: each folder describes its language; its calques compile, catch their examples and flag its benchmark", () => {
  assert.ok(listLanguages().length >= 1);
  for (const code of listLanguages()) {
    const info = languageInfo(code);
    assert.equal(info?.code, code, `languages/${code}/language.json names another code`);
    assert.ok(info.name, `languages/${code}/language.json has no name`);
    const calques = loadCalques(code);
    for (const c of calques) {
      assert.doesNotThrow(() => new RegExp(c.find, "gi"), `${code}: ${c.find}`);
      if (c.example) assert.equal(calqueHits(c.example, [c]).length > 0, true, `${code}: "${c.find}" misses its example`);
      if (c.correct) assert.deepEqual(calqueHits(c.correct, [c]), [], `${code}: "${c.find}" flags its corrected sentence`);
    }
    const expect = JSON.parse(readIf(languageFile(code, "test", "expect.json")) ?? "{}");
    const key = readIf(languageFile(code, "benchmark", "key.json"));
    if (key && expect.calquesFlagBenchmarkAtLeast) {
      const flagged = JSON.parse(key).filter((k) => calqueHits(k.was, calques).length);
      assert.ok(flagged.length >= expect.calquesFlagBenchmarkAtLeast, `${code}: flagged ${flagged.length}`);
    }
  }
  assert.equal(languageInfo("xx"), null);
  assert.equal(languageInfo("../lib"), null);
});

test("languages: no calque list flags the clean English texts", () => {
  for (const code of listLanguages()) {
    const calques = loadCalques(code);
    for (const [name, text] of clean) assert.deepEqual(calqueHits(text, calques), [], `${code}: false alarms in test/clean/${name}`);
  }
});

test("languages: a language in the Latin alphabet is not taken for English, and English still is", () => {
  const english = [
    "Reads the configuration from the user's folder.",
    "This function checks whether the file exists and is valid.",
    "Install from a local folder.",
  ];
  try {
    for (const code of listLanguages()) {
      useLanguage(code);
      for (const s of english) assert.ok(isEnglishProse(s), `${code}: "${s}" not taken for English`);
      const expect = JSON.parse(readIf(languageFile(code, "test", "expect.json")) ?? "{}");
      for (const s of expect.notEnglish ?? []) assert.ok(!isEnglishProse(s), `${code}: "${s}" taken for English`);
    }
  } finally {
    useLanguage(null);
  }
});

test("languages: nothing outside languages/ names a language or a language's files", () => {
  const root = path.join(LANGUAGES_DIR, "..");
  const names = listLanguages().map((c) => languageInfo(c).name);
  const pattern = new RegExp(`languages[\\\\/](${listLanguages().join("|")})\\b|\\b(${names.join("|")})\\b|-(${listLanguages().join("|")})\\.json`);
  const files = walk(root, ["lib/**/*.mjs", "scripts/**/*.mjs", "hooks/**/*.json", "agents/**/*.md", ".claude-plugin/*.json", "package.json"]);
  for (const f of files) assert.doesNotMatch(fs.readFileSync(f, "utf8"), pattern, path.relative(root, f));
});

// Task 4: the store, and Task 5: the log

import { knownPassages, addKnown, passageKey } from "../lib/store.mjs";
import { appendErrors, warnings } from "../lib/log.mjs";
import { writeChunks, readerLines, shellPath, markReadLines } from "../lib/journal.mjs";
import { spawnSync } from "node:child_process";
import { termsSection } from "../lib/terms.mjs";
import { isCommit, commitMessage, commitFiles, commitPlan, blobs } from "../lib/git.mjs";

test("store: known passages round-trip, and whitespace does not change a passage's key", () => {
  const env = { ENGSTICKLER_HOME: tmp() };
  assert.equal(passageKey("A  rule\nis approved."), passageKey("A rule is approved."));
  addKnown([passageKey("One known passage.")], env);
  addKnown([passageKey("One known passage."), passageKey("Another one.")], env);
  assert.equal(knownPassages(env).size, 2);
});

test("log: the most frequent phrase comes first in the writer's warnings", () => {
  const env = { ENGSTICKLER_HOME: tmp() };
  appendErrors([{ phrase: "at a push", correction: "on push", kind: "calque" }], { env });
  appendErrors([{ phrase: "stands in", correction: "is in", kind: "calque" }], { env });
  appendErrors([{ phrase: "At a push", correction: "when pushing", kind: "calque" }], { env });
  const lines = warnings(20, env).split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /"At a push" → "when pushing" \(calque, 2 times\)/);
  assert.equal(warnings(1, env).split("\n").length, 1);
});

test("writeChunks: every file's passages go to chunks of one kind, each within its word limit", () => {
  const dir = tmp();
  const para = (n) => ({ where: `line ${n}`, text: Array.from({ length: 40 }, () => "word").join(" ") });
  const pending = [
    { path: "/p/docs/a.md", passages: [para(1), para(3), para(5)] },
    { path: "/p/CLAUDE.md", passages: [para(1)] },
  ];
  const chunks = writeChunks(pending, dir, 100);
  assert.deepEqual(chunks.map((c) => [path.basename(c.file), c.words]), [
    ["chunk-1.md", 80],
    ["chunk-2.md", 80],
  ]);
  assert.match(fs.readFileSync(chunks[0].file, "utf8"), /^### \/p\/docs\/a\.md · line 1/);
  assert.match(fs.readFileSync(chunks[1].file, "utf8"), /### \/p\/CLAUDE\.md · line 1/);
});

test("termsSection: only the rows whose terms occur in the text as whole words, each under its table's header row", () => {
  const file = path.join(tmp(), "terms.md");
  fs.writeFileSync(
    file,
    [
      "# Terms",
      "",
      "| Term | Rendering |",
      "|---|---|",
      "| **batch** | the rendering of batch |",
      "| log | the rendering of log |",
      "| `source item` / SourceItem; chunk, reader | the rendering of source item |",
      "| discovery (formerly sweep) | the rendering of discovery |",
      "",
      "| Abbreviation | Full form |",
      "|---|---|",
      "| UI | user interface |",
    ].join("\n"),
  );
  const section = (text) => termsSection(text, [file]);
  // "Batch" matches regardless of case. "log" does not match: it occurs only inside "catalog" and "logins".
  // "SourceItem" matches as one of a row's terms. The text above the file's first table comes above its rows.
  assert.equal(
    section("A Batch holds one SourceItem. The catalog lists the logins."),
    ["## Terms", "", "# Terms", "", "| Term | Rendering |", "|---|---|", "| **batch** | the rendering of batch |", "| `source item` / SourceItem; chunk, reader | the rendering of source item |", "", ""].join("\n"),
  );
  assert.match(section("Each source\nitem is read."), /rendering of source item/);
  assert.match(section("The reader reads it."), /rendering of source item/);
  // A parenthetical remark is not a term. A second table keeps its own header row.
  assert.match(section("Discovery runs at night."), /rendering of discovery/);
  assert.equal(section("A sweep runs at night."), "");
  assert.match(section("The UI shows the log."), /\| Abbreviation \| Full form \|\n\|---\|---\|\n\| UI \| user interface \|/);
  assert.equal(section("The guide says nothing of them."), "");
  assert.equal(termsSection("A batch.", [path.join(tmp(), "missing.md")]), "");
});

test("termsSection: a term's last word matches its endings, a separator cell may hold one dash, and the text above the first heading of level 2 comes above the rows", () => {
  const file = path.join(tmp(), "terms.md");
  fs.writeFileSync(
    file,
    [
      "# Terms of the house",
      "",
      "Only a row whose Note says it is the owner's is approved.",
      "",
      "## The pipeline",
      "",
      "| Term | Rendering | Note |",
      "|-|:-:|-|",
      "| job | the rendering of job | the owner's |",
      "| chunk | the rendering of chunk | a suggestion |",
      "| walk | the rendering of walk | a suggestion |",
      "| query | the rendering of query | a suggestion |",
      "| log | the rendering of log | a suggestion |",
    ].join("\n"),
  );
  const section = (text) => termsSection(text, [file]);
  const cases = [
    ["Two jobs ran.", "job"],
    ["The job’s chunks are read.", "chunk"],
    ["The agent walked the tree while walking.", "walk"],
    ["Both queries failed, and one query's plan was queried.", "query"],
    ["The logs grow.", "log"],
  ];
  for (const [text, term] of cases) assert.match(section(text), new RegExp(`rendering of ${term}`), text);
  // An ending never makes a term match part of a longer word.
  assert.equal(section("The catalog lists the logins."), "");
  // A level-2 heading is not part of the text above the rows.
  assert.equal(
    section("Two jobs ran."),
    ["## Terms", "", "# Terms of the house", "", "Only a row whose Note says it is the owner's is approved.", "", "| Term | Rendering | Note |", "|-|:-:|-|", "| job | the rendering of job | the owner's |", "", ""].join("\n"),
  );
});

test("writeChunks: a chunk starts with the rows of the terms its passages use", () => {
  const dir = tmp();
  const file = path.join(dir, "terms.md");
  fs.writeFileSync(file, "| Term | Rendering |\n|---|---|\n| batch | the rendering of batch |\n| reader | the rendering of reader |\n");
  const [chunk] = writeChunks([{ path: "/p/a.md", passages: [{ where: "line 1", text: "A batch is read in the background." }] }], path.join(dir, "c"), 100, { terms: [file] });
  const text = fs.readFileSync(chunk.file, "utf8");
  assert.ok(text.startsWith("## Terms\n\n| Term | Rendering |\n|---|---|\n| batch | the rendering of batch |\n\n### /p/a.md · line 1\n"), text);
  assert.doesNotMatch(text, /rendering of reader/);
});

test("readerLines: each group names its number of readers; the line on what to give each reader comes once", () => {
  const chunks = [{ file: "/s/chunk-1.md", words: 12 }];
  const lines = readerLines(
    [
      { name: "documents", readers: 2, chunks },
      { name: "other", readers: 1, chunks: [{ file: "/s/other-1.md", words: 5 }] },
      { name: "fixes", readers: 0, chunks: [] },
    ],
    { root: "/p", language: "Russian" },
  );
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^Run 2 engstickler:reader agents in parallel on each of:\n- \/s\/chunk-1\.md \(12 words\)$/);
  assert.match(lines[1], /^Run one engstickler:reader on each of:\n- \/s\/other-1\.md \(5 words\)$/);
  assert.match(lines[2], /the project root \/p, the chunk file's path, and the language to translate into \(Russian\)/);
});

test("shellPath: one quoting for both shells when one is safe, and for one named shell a quoting of any path", () => {
  assert.equal(shellPath("D:\\Work\\my project"), "'D:\\Work\\my project'");
  assert.equal(shellPath("/home/u/x $(touch y) `z`"), "'/home/u/x $(touch y) `z`'");
  assert.equal(shellPath("C:\\Users\\O'Brien\\repo"), '"C:\\Users\\O\'Brien\\repo"');
  // A typographic single quote ends a single-quoted string in PowerShell.
  assert.equal(shellPath("C:\\it’s"), '"C:\\it’s"');
  for (const unsafe of ["/it's $(x)", "/it's `x`", '/it\'s "x"', "/it's !x", "\\\\server\\it's", "/a\nb"]) assert.equal(shellPath(unsafe), null, unsafe);
  const odd = "C:\\it's ‘x’ $(touch pwned) `y` \"z\" !w";
  assert.equal(shellPath(odd, "bash"), "'C:\\it'\\''s ‘x’ $(touch pwned) `y` \"z\" !w'");
  assert.equal(shellPath(odd, "powershell"), "'C:\\it''s ‘‘x’’ $(touch pwned) `y` \"z\" !w'");
  assert.equal(shellPath("/a\nb", "bash"), null);
  // Each shell that is installed reads its quoting back as the original path.
  const shells = {
    bash: (q) => spawnSync("bash", ["-c", `printf %s ${q}`], { encoding: "utf8" }),
    powershell: (q) => spawnSync("pwsh", ["-NoProfile", "-Command", `[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Console]::Out.Write(${q})`], { encoding: "utf8" }),
  };
  for (const [shell, run] of Object.entries(shells)) {
    const r = run(shellPath(odd, shell));
    if (r.error) continue;
    assert.equal(r.stdout, odd, shell);
  }
});

test("markReadLines: one command for a named shell or a path safe in both, a form for each shell otherwise, never a bare script name", () => {
  assert.deepEqual(markReadLines("/p/es.mjs", "/w/repo", 3, "Mark it:"), ["Mark it: node '/p/es.mjs' checked '/w/repo' 3"]);
  assert.deepEqual(markReadLines("/p/es.mjs", "/w/it's $(x)", 3, "Mark it:", "bash"), ["Mark it: node '/p/es.mjs' checked '/w/it'\\''s $(x)' 3"]);
  assert.deepEqual(markReadLines("/p/es.mjs", "/w/it's $(x)", 3, "Mark it:"), [
    "Mark it:",
    "- in bash: node '/p/es.mjs' checked '/w/it'\\''s $(x)' 3",
    "- in PowerShell: node '/p/es.mjs' checked '/w/it''s $(x)' 3",
  ]);
  // A root with a control character is left out, and the agent runs the command in the work tree.
  const [command, where] = markReadLines("/p/es.mjs", "/w/a\nb", 3, "Mark it:");
  assert.equal(command, "Mark it: node '/p/es.mjs' checked 3");
  assert.match(where, /^Run this command in a folder of the work tree/);
  // A path of es.mjs that no shell can take gives no command at all.
  const lines = markReadLines("/p/a\nb/es.mjs", "/w/repo", 3, "Mark it:");
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /node/);
});

test("blobs: the committed text of tracked files, two in one call; nothing for a path with no version at HEAD", () => {
  const repo = tmp();
  const git = (...args) => spawnSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { encoding: "utf8" });
  git("init", "-q");
  // The non-ASCII text comes first, so that a parser that counted characters instead of bytes would misread the next answer.
  const wide = "# Заметки\n\nThe rule — «правило» — applies ✓.\n";
  const plain = "A plain committed paragraph.\n";
  put(repo, "docs/wide.md", wide);
  put(repo, "plain.md", plain);
  git("add", "-A");
  git("commit", "-q", "-m", "Two files");
  put(repo, "plain.md", "The working tree has changed since the commit.\n");
  put(repo, "docs/new.md", "A file that git does not track.\n");
  const texts = blobs(repo, ["HEAD:docs/wide.md", "HEAD:plain.md", "HEAD:docs/new.md", "HEAD:gone.md"]);
  assert.deepEqual([...texts.values()], [wide, plain]);
  assert.equal(texts.get("HEAD:plain.md"), plain);
});

// Task 6: git commands

test("commitMessage: -m values, heredocs, PowerShell here-strings, -F, and none", () => {
  const msg = (cmd, cwd) => commitMessage(cmd, cwd).message;
  assert.equal(msg('git commit -m "First line" -m "Second paragraph"'), "First line\n\nSecond paragraph");
  const heredoc = [
    "git add -A && git commit -m \"$(cat <<'EOF'",
    "Plugin: the readers run at the end of each response",
    "",
    "Details follow; with a semicolon and a | pipe.",
    "EOF",
    ")\"",
  ].join("\n");
  assert.equal(msg(heredoc), "Plugin: the readers run at the end of each response\n\nDetails follow; with a semicolon and a | pipe.");
  const ps = ["git commit -m @'", "Guide: a message written as a PowerShell here-string", "'@"].join("\n");
  assert.equal(msg(ps), "Guide: a message written as a PowerShell here-string");
  const stdinHeredoc = ["git commit -F - <<\"EOF\"", "Guide: a message read from standard input", "EOF"].join("\n");
  assert.equal(msg(stdinHeredoc), "Guide: a message read from standard input");
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "msg.txt"), "A message kept in a file.");
  assert.equal(msg("git commit -F msg.txt", dir), "A message kept in a file.");
  assert.equal(msg("git commit --amend --no-edit"), null);
  assert.equal(msg("git commit -am 'Quick fix of the guide'"), "Quick fix of the guide");
  assert.equal(msg('git commit -m"No space before the message"'), "No space before the message");
  assert.equal(msg('python -m pytest -q && git commit -m "Tests: the parser reads one call"'), "Tests: the parser reads one call");
  assert.equal(msg('git tag -m "a tag" v1 && git commit -m "Only this message counts here"'), "Only this message counts here");
  assert.deepEqual(commitMessage("git commit -F missing-file.txt", dir), { unreadable: true });
});

test("isCommit: a git commit anywhere in a command line, but not in the text of a heredoc or in another command's arguments", () => {
  assert.ok(isCommit("git add . && git commit -m 'x'"));
  assert.ok(isCommit("git -C x commit -F msg.txt"));
  assert.ok(!isCommit("git log --grep commit"));
  assert.ok(!isCommit("echo git commit"));
  assert.ok(!isCommit("git push origin main"));
  assert.ok(!isCommit("git push && cat <<'EOF'\nThen run git commit to record it.\nEOF"));
});

test("passages: a byte-order mark before JSON, and a long block with no blank lines", () => {
  const json = "﻿" + JSON.stringify({ rules: Array.from({ length: 50 }, (_, i) => `Rule ${i} says one plain thing about the system.`) });
  const changed = JSON.parse(json.slice(1));
  changed.rules[20] = "Rule twenty now says something else about the system.";
  const out = changedPassages(json, "﻿" + JSON.stringify(changed), "json");
  assert.deepEqual(out.map((p) => p.where), ["/rules/20"]);
  const lines = Array.from({ length: 200 }, (_, i) => `Line ${i} of a long block says one plain thing.`);
  const before = lines.join("\n");
  lines[120] = "Line one hundred and twenty now says something new.";
  const md = changedPassages(before, lines.join("\n"), "markdown");
  assert.equal(md.length, 1);
  assert.equal(md[0].where, "line 121");
});

// Task 7: the readers, the manifest and the grading

import { gradeReport } from "../lib/bench.mjs";

const repoFile = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const frontmatter = (t) => Object.fromEntries([...t.split("---")[1].matchAll(/^(\w+): (.*)$/gm)].map((m) => [m[1], m[2]]));

test("reader: one kind of reader, on Sonnet at medium effort", () => {
  const reader = repoFile("agents/reader.md");
  assert.deepEqual([frontmatter(reader).name, frontmatter(reader).model, frontmatter(reader).effort], ["reader", "sonnet", "medium"]);
  assert.deepEqual(fs.readdirSync(new URL("../agents/", import.meta.url)), ["reader.md"]);
});

test("manifest and hooks: the plugin is engstickler, and its two hooks, at the session start and before a shell command, call the one script", () => {
  assert.equal(JSON.parse(repoFile(".claude-plugin/plugin.json")).name, "engstickler");
  assert.equal(JSON.parse(repoFile(".claude-plugin/marketplace.json")).plugins[0].name, "engstickler");
  const hooks = JSON.parse(repoFile("hooks/hooks.json")).hooks;
  assert.deepEqual(Object.keys(hooks).sort(), ["PreToolUse", "SessionStart"]);
  assert.deepEqual(hooks.PreToolUse.map((g) => g.matcher), ["Bash|PowerShell"]);
  for (const groups of Object.values(hooks)) for (const g of groups) for (const h of g.hooks) assert.match(h.command, /scripts\/hook\.mjs" (session-start|pre-bash)$/);
});

test("gradeReport: a quoted phrase in the same node and part catches the key items it is in", () => {
  const key = JSON.parse(fs.readFileSync(languageFile("ru", "benchmark", "key.json"), "utf8"));
  const report = [
    "### Node 1.6.1 · text",
    "TRANSLATION: …",
    "TWO READINGS: none",
    'LANGUAGE: - "at a push" → "on push" — calque',
  ].join("\n");
  const g = gradeReport(report, key);
  const atPush = key.map((k, i) => [k, i + 1]).filter(([k]) => k.num === "1.6.1" && k.field === "text" && /at a push/i.test(k.was));
  assert.ok(atPush.length >= 1);
  for (const [, i] of atPush) assert.ok(g.own.includes(i));
  const elsewhere = key.map((k, i) => [k, i + 1]).filter(([k]) => !(k.num === "1.6.1" && k.field === "text") && /at a push/i.test(k.was));
  for (const [, i] of elsewhere) assert.ok(g.propagated.includes(i) && !g.own.includes(i));
  assert.equal(gradeReport(report.replace('"at a push"', '"on push"'), key).own.length, 0);
});

test("instant: a long sentence is reported, except in an article; code and links are not words", () => {
  const long = Array.from({ length: 15 }, () => "a word").join(" ") + ".";
  const calques = [];
  assert.equal(instantFindings(long, { calques, sentenceWords: 25, article: false }).filter((f) => f.type === "long").length, 1);
  assert.equal(instantFindings(long, { calques, sentenceWords: 25, article: true }).length, 0);
  const withCode = "Run `node scripts/es.mjs checked session-id-here` and see https://example.com/very/long/path now.";
  assert.equal(instantFindings(withCode, { calques, sentenceWords: 6, article: false }).filter((f) => f.type === "long").length, 0);
});

// The check when the agent commits: the significant documents and the journal of a repository

import { significantDocuments, mentionsIn, importsIn } from "../lib/discover.mjs";
import { docsConfig } from "../lib/config.mjs";
import { loadJournal, ensureBaseline, absorbOtherAuthors, unreadDocuments, recordSettled, setCheckpoint, withDepth, likeness, openBatch, closeBatch, isAbandoned } from "../lib/journal.mjs";

// A repository whose commits carry the user's email address, with git's global and system settings isolated from the test.
function repo() {
  const root = tmp();
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, "..", `${path.basename(root)}.gitconfig`), GIT_CONFIG_NOSYSTEM: "1" };
  fs.writeFileSync(gitEnv.GIT_CONFIG_GLOBAL, "[init]\n\tdefaultBranch = main\n");
  process.env.GIT_CONFIG_GLOBAL = gitEnv.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  const git = (...args) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8", env: gitEnv });
  git("init", "-q");
  git("config", "user.name", "Me");
  git("config", "user.email", "me@example.com");
  const commit = (msg, email) => (email ? git("-c", `user.email=${email}`, "commit", "-q", "-m", msg) : git("commit", "-q", "-m", msg));
  return { root, git, commit };
}
const stateEnv = () => {
  const home = tmp();
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  return { ENGSTICKLER_HOME: tmp(), ENGSTICKLER_USER_HOME: home };
};
const cfgWith = (over = {}) => ({ ...DEFAULTS, ...over, docs: { ...DEFAULTS.docs, ...(over.docs ?? {}) }, limits: { ...DEFAULTS.limits, ...(over.limits ?? {}) } });
const sources = (map, rel) => [...(map.get(rel) ?? [])].sort();

test("mentionsIn and importsIn: paths with a folder between backticks, parentheses or brackets; imports after an @", () => {
  assert.deepEqual(mentionsIn("Read `.claude/vt/rules.md`, [the guide](docs/guide.md) and (./notes/a.mdx). Not `CLAUDE.md` or `a/b.json`."), [
    ".claude/vt/rules.md",
    "docs/guide.md",
    "notes/a.mdx",
  ]);
  assert.deepEqual(importsIn("See @docs/principles.md\n@../shared/rules.md and mail@example.com"), ["docs/principles.md", "../shared/rules.md"]);
});

test("significantDocuments: tracked documents, instruction files that git ignores, and documents that instructions import or mention", () => {
  const { root, git } = repo();
  const env = stateEnv();
  const home = path.join(env.ENGSTICKLER_USER_HOME, ".claude");
  put(root, ".gitignore", "CLAUDE.local.md\n.claude/\nprivate/\n.ai_docs/\nnotes/\nfixtures/\n");
  put(root, "README.md", "The project.");
  put(root, "specs/a.json", "{}");
  put(root, "src/app.js", "// code");
  put(root, "CLAUDE.md", "Rules of the project. @private/imported.md\nRead [the notes](notes/kept.md).");
  put(root, "CLAUDE.local.md", "The user's own rules for this project.");
  put(root, ".claude/skills/site/SKILL.md", "A project skill that git ignores. It writes `.ai_docs/tasks.md`.");
  put(root, ".claude/agents/reviewer.md", "A project subagent.");
  put(root, ".claude/settings.local.json", "{}");
  put(root, "private/imported.md", "Imported by CLAUDE.md.");
  put(root, "notes/kept.md", "Mentioned by CLAUDE.md.");
  put(root, "notes/rules.md", "Mentioned by the user's skill.");
  put(root, "notes/plugin.md", "Mentioned by a plugin's command.");
  put(root, "notes/unmentioned.md", "Nobody mentions this file.");
  put(root, ".ai_docs/tasks.md", "Agent notes.");
  put(root, "fixtures/env/CLAUDE.md", "A test fixture, not an instruction file of this project.");
  put(home, "skills/mine/SKILL.md", "Keep `notes/rules.md` up to date. Also see `.claude/settings.local.json`, `../outside.md` and `.git/x.md`.");
  put(home, "plugins/cache/p/1.0/commands/go.md", "Write the plan to `notes/plugin.md`.");
  put(root, ".git/x.md", "Inside git's own folder.");
  put(path.dirname(root), "outside.md", "Outside the project.");
  git("add", "-A");
  const map = significantDocuments(root, DEFAULTS, env);
  assert.deepEqual([...map.keys()].sort(), [
    ".claude/agents/reviewer.md",
    ".claude/skills/site/SKILL.md",
    "CLAUDE.local.md",
    "CLAUDE.md",
    "README.md",
    "notes/kept.md",
    "notes/plugin.md",
    "notes/rules.md",
    "private/imported.md",
    "specs/a.json",
  ]);
  assert.deepEqual(sources(map, "CLAUDE.md"), ["git", "instruction"]);
  assert.deepEqual(sources(map, "CLAUDE.local.md"), ["instruction"]);
  assert.deepEqual(sources(map, "private/imported.md"), ["import:CLAUDE.md"]);
  assert.deepEqual(sources(map, "notes/rules.md"), ["mention:~/.claude/skills/mine/SKILL.md"]);
  assert.deepEqual(sources(map, "notes/plugin.md"), ["mention:~/.claude/plugins/cache/p/1.0/commands/go.md"]);
  // A repository's own setting adds to the general exclusions.
  const own = { ...DEFAULTS, projects: { [root]: { docs: { exclude: ["notes/**"] } } } };
  assert.deepEqual(docsConfig(own, root).exclude.slice(-1), ["notes/**"]);
  assert.ok(![...significantDocuments(root, own, env).keys()].some((rel) => rel.startsWith("notes/")));
});

test("significantDocuments: a symbolic link to a file outside the project is left out; one to a file inside it stays", (t) => {
  const { root, git } = repo();
  const env = stateEnv();
  const secret = path.join(tmp(), "secret.md");
  fs.writeFileSync(secret, "A private file elsewhere on the machine.");
  put(root, "README.md", "The project.");
  try {
    fs.symlinkSync(secret, path.join(root, "leak.md"), "file");
    fs.symlinkSync(path.join(root, "README.md"), path.join(root, "AGENTS.md"), "file");
  } catch {
    return t.skip("this system does not let the test create symbolic links");
  }
  put(root, "CLAUDE.md", "See [the notes](leak.md) and @leak.md");
  git("add", "-A");
  assert.deepEqual([...significantDocuments(root, DEFAULTS, env).keys()].sort(), ["AGENTS.md", "CLAUDE.md", "README.md"]);
});

test("significantDocuments: a changed instruction file is read again for its mentions, an unchanged one comes from the cache", () => {
  const { root } = repo();
  const env = stateEnv();
  const skill = path.join(env.ENGSTICKLER_USER_HOME, ".claude", "skills", "mine", "SKILL.md");
  put(root, ".gitignore", "notes/\n");
  put(root, "notes/a.md", "First.");
  put(root, "notes/b.md", "Second.");
  put(path.dirname(skill), "SKILL.md", "See `notes/a.md`.");
  assert.ok(significantDocuments(root, DEFAULTS, env).has("notes/a.md"));
  const cache = JSON.parse(fs.readFileSync(path.join(env.ENGSTICKLER_HOME, "mentions.json"), "utf8"));
  assert.deepEqual(Object.values(cache).map((c) => c.mentions), [["notes/a.md"]]);
  fs.writeFileSync(skill, "See `notes/b.md` now.");
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(skill, later, later);
  const map = significantDocuments(root, DEFAULTS, env);
  assert.ok(map.has("notes/b.md") && !map.has("notes/a.md"));
});

test("unreadDocuments: unknown passages go to the readers; the registry skips an unchanged file without opening it", () => {
  const { root, git } = repo();
  const env = stateEnv();
  put(root, "docs/guide.md", "The guide explains one thing.\n\nIt explains a second thing too.\n");
  git("add", "-A");
  const first = unreadDocuments(root, DEFAULTS, env);
  assert.deepEqual(first.pending.map((f) => [f.rel, f.passages.length]), [["docs/guide.md", 2]]);
  addKnown(first.pending[0].passages.map((p) => passageKey(p.text)), env);
  const second = unreadDocuments(root, DEFAULTS, env);
  assert.deepEqual(second.pending, []);
  assert.deepEqual(Object.keys(second.settled), ["docs/guide.md"]);
  recordSettled(root, second.settled, env);
  assert.equal(loadJournal(root, env).files["docs/guide.md"].hash.length, 40);
  // With the same size and modification time, the file is not opened, so even a new paragraph of the same length is not detected.
  const abs = path.join(root, "docs", "guide.md");
  const st = fs.statSync(abs);
  fs.writeFileSync(abs, "The guide explains one THING.\n\nIt explains a second thing too.\n");
  fs.utimesSync(abs, st.atime, st.mtime);
  assert.deepEqual(unreadDocuments(root, DEFAULTS, env).pending, []);
  // A new modification time with the same content as the registry's entry: the registry takes the new time, and nothing is read.
  fs.writeFileSync(abs, "The guide explains one thing.\n\nIt explains a second thing too.\n");
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(abs, later, later);
  const third = unreadDocuments(root, DEFAULTS, env);
  assert.deepEqual(third.pending, []);
  assert.equal(third.settled["docs/guide.md"].mtimeMs, Math.round(fs.statSync(abs).mtimeMs));
});

test("ensureBaseline: committed text on every branch and the text of ignored documents become known; uncommitted text does not", () => {
  const { root, git, commit } = repo();
  const env = stateEnv();
  put(root, ".gitignore", "CLAUDE.local.md\n");
  put(root, "docs/guide.md", "Committed on the main branch.\n");
  git("add", "-A");
  commit("Main");
  git("checkout", "-q", "-b", "side");
  put(root, "docs/side.md", "Committed on the side branch only.\n");
  git("add", "-A");
  commit("Side");
  git("checkout", "-q", "main");
  put(root, "CLAUDE.local.md", "The user's own rules, which git ignores.\n");
  put(root, "docs/guide.md", "Committed on the main branch.\n\nWritten since the last commit.\n");
  assert.equal(ensureBaseline(root, DEFAULTS, env), "");
  const known = knownPassages(env);
  for (const t of ["Committed on the main branch.", "Committed on the side branch only.", "The user's own rules, which git ignores."]) assert.ok(known.has(passageKey(t)), t);
  assert.ok(!known.has(passageKey("Written since the last commit.")));
  assert.equal(loadJournal(root, env).checkpoint.length, 40);
  assert.deepEqual(unreadDocuments(root, DEFAULTS, env).pending.flatMap((f) => f.passages.map((p) => p.text)), ["Written since the last commit."]);
  // The baseline is built once.
  put(root, "CLAUDE.local.md", "A rule added later.\n");
  ensureBaseline(root, DEFAULTS, env);
  assert.ok(!knownPassages(env).has(passageKey("A rule added later.")));
});

test("ensureBaseline: a repository with no commits has its text recorded only above the word limit", () => {
  const small = repo();
  const env = stateEnv();
  put(small.root, "README.md", "A new project with a short README.\n");
  assert.equal(ensureBaseline(small.root, DEFAULTS, env), "");
  assert.ok(!knownPassages(env).has(passageKey("A new project with a short README.")));
  const big = repo();
  put(big.root, "README.md", "An imported project whose README is long enough.\n");
  const note = ensureBaseline(big.root, cfgWith({ limits: { baselineWords: 5 } }), env);
  assert.match(note, /has no commits yet\. The 8 words of its documents were recorded as known without being read\./);
  assert.ok(knownPassages(env).has(passageKey("An imported project whose README is long enough.")));
});

test("absorbOtherAuthors: what other authors committed since the checkpoint becomes known; the user's own commits stay unread", () => {
  const { root, git, commit } = repo();
  const env = stateEnv();
  put(root, "docs/guide.md", "The first paragraph.\n");
  git("add", "-A");
  commit("Start");
  ensureBaseline(root, DEFAULTS, env);
  put(root, "docs/guide.md", "The first paragraph.\n\nA teammate wrote this paragraph.\n");
  git("add", "-A");
  commit("Teammate", "Teammate@Example.com");
  put(root, "docs/guide.md", "The first paragraph.\n\nA teammate wrote this paragraph.\n\nThe user committed this without the agent.\n");
  git("add", "-A");
  commit("Me");
  assert.equal(absorbOtherAuthors(root, DEFAULTS, env), 1);
  const known = knownPassages(env);
  assert.ok(known.has(passageKey("A teammate wrote this paragraph.")));
  assert.ok(!known.has(passageKey("The user committed this without the agent.")));
  setCheckpoint(root, env);
  assert.equal(absorbOtherAuthors(root, DEFAULTS, env), 0);
});

test("absorbOtherAuthors: while a merge waits for its commit, what other authors wrote in the merged commits becomes known", () => {
  const { root, git, commit } = repo();
  const env = stateEnv();
  put(root, "docs/guide.md", "The first paragraph.\n");
  git("add", "-A");
  commit("Start");
  ensureBaseline(root, DEFAULTS, env);
  git("checkout", "-q", "-b", "theirs");
  put(root, "docs/guide.md", "The first paragraph.\n\nA teammate wrote this on another branch.\n");
  git("add", "-A");
  commit("Teammate", "mate@example.com");
  git("checkout", "-q", "main");
  put(root, "notes.md", "A note of the user's own.\n");
  git("add", "-A");
  commit("Mine");
  git("merge", "--no-commit", "--no-ff", "-q", "theirs");
  absorbOtherAuthors(root, DEFAULTS, env);
  assert.ok(knownPassages(env).has(passageKey("A teammate wrote this on another branch.")));
});

test("openBatch and closeBatch: chunks by group, the passages become known, and a fix of one of them has depth 1", () => {
  const { root } = repo();
  const env = stateEnv();
  const file = path.join(root, "docs", "guide.md");
  const group = (name, readers, texts) => ({ name, readers, files: withDepth([{ path: file, passages: texts.map((text, i) => ({ where: `line ${i + 1}`, text })) }], []) });
  const batch = openBatch(root, "s1", [group("documents", 2, ["The guide explains how the check works."]), group("other", 1, ["The commit adds a guide."])], DEFAULTS, env);
  assert.equal(batch.n, 1);
  assert.deepEqual(batch.groups.map((g) => [g.name, g.readers, g.chunks.length]), [["documents", 2, 1], ["other", 1, 1]]);
  assert.match(fs.readFileSync(batch.groups[0].chunks[0].file, "utf8"), /The guide explains how the check works\./);
  const j = loadJournal(root, env);
  assert.equal(j.batch.session, "s1");
  assert.equal(isAbandoned(j.batch, DEFAULTS), false);
  assert.equal(isAbandoned({ ...j.batch, openedAt: Date.now() - 3 * 3600 * 1000 }, DEFAULTS), true);
  assert.equal(closeBatch(root, 2, env), 0);
  assert.equal(closeBatch(root, 1, env), 1);
  assert.equal(fs.existsSync(path.dirname(batch.groups[0].chunks[0].file)), false);
  assert.ok(knownPassages(env).has(passageKey("The commit adds a guide.")));
  const after = loadJournal(root, env);
  assert.equal(after.batch, null);
  assert.equal(after.nextBatch, 2);
  const [fixed] = withDepth([{ path: file, passages: [{ where: "line 1", text: "The guide explains how the check runs." }] }], after.read);
  assert.equal(fixed.passages[0].depth, 1);
});

test("withDepth: a second fix that is closer to the original than to the first fix still counts as a second fix", () => {
  const file = "/p/docs/guide.md";
  const original = "A batch that no session marks as read within limits.batchHours is dropped.";
  const first = "A batch that no session marks as read within the number of hours that limits.batchHours sets is dropped.";
  const second = "A batch that no session marks as read within limits.batchHours hours is discarded.";
  const read = [
    { path: file, text: original, depth: 0 },
    { path: file, text: first, depth: 1 },
  ];
  // The second fix shares more words with the original than with the first fix.
  assert.ok(likeness(second, original) > likeness(second, first));
  const at = (text) => withDepth([{ path: file, passages: [{ where: "line 1", text }] }], read)[0].passages[0].depth;
  assert.equal(at(second), 2);
  // A passage that is similar only to the original is its first fix.
  assert.equal(withDepth([{ path: file, passages: [{ where: "line 1", text: second }] }], [read[0]])[0].passages[0].depth, 1);
  // A passage in another file, or one that shares too few words, is new text.
  assert.equal(withDepth([{ path: "/p/other.md", passages: [{ where: "line 1", text: second }] }], read)[0].passages[0].depth, 0);
  assert.equal(at("The readers read every passage that changed."), 0);
});

test("passages of kind doc: only the documentation comments in code, the /** */ blocks and the docstrings", () => {
  const code = [
    "// A line comment that explains how the loop below works in some detail.",
    "/* A plain block comment that explains a workaround for the old parser. */",
    "/**",
    " * Returns the number of passages that the readers have not read yet.",
    " */",
    "def f():",
    '    """Reads the file and returns the passages that it contains."""',
    "# A hash comment that says why the value below is a constant.",
  ].join("\n");
  assert.deepEqual(
    passages(code, "doc").map((p) => p.text),
    ["Returns the number of passages that the readers have not read yet.", "Reads the file and returns the passages that it contains."],
  );
  assert.equal(passages(code, "code").length, 5);
  assert.ok(passages(code, "code").every((p) => Object.keys(p).join() === "where,text"));
});

test("commitPlan: a folder written as the shell writes it: ~ for the home folder, /d/ for a drive in Git Bash, and cd after cd", () => {
  const { root, git, commit } = repo();
  put(root, "a.md", "one");
  git("add", "-A");
  commit("Start");
  const real = fs.realpathSync(root);
  const at = (cmd) => commitPlan(cmd, os.tmpdir())?.root;
  const home = process.env.HOME;
  process.env.HOME = path.dirname(real);
  try {
    assert.equal(at(`git -C ~/${path.basename(real)} commit -m x`), real);
    assert.equal(at(`cd ~ && cd ${path.basename(real)} && git commit -m x`), real);
  } finally {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  }
  if (process.platform === "win32") {
    const msys = real.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`).replace(/\\/g, "/");
    assert.equal(at(`cd ${msys} && git commit -m x`), real);
    assert.equal(at(`git -C ${msys} commit -m x`), real);
  }
});

test("commitFiles: staged files, an earlier git add, -a, and the paths that the commit names", () => {
  const { root, git, commit } = repo();
  put(root, "a.md", "one");
  put(root, "b.md", "one");
  put(root, "src/c.js", "one");
  git("add", "-A");
  commit("Start");
  put(root, "a.md", "two");
  put(root, "b.md", "two");
  put(root, "src/c.js", "two");
  put(root, "src/new.js", "new");
  assert.equal(commitFiles("git status", root), null);
  assert.deepEqual(commitFiles("git commit -m 'Nothing staged'", root), []);
  git("add", "a.md");
  assert.deepEqual(commitFiles('git commit -m "Staged only"', root), ["a.md"]);
  assert.deepEqual(commitFiles("git add src && git commit -F msg.txt", root), ["a.md", "src/c.js", "src/new.js"]);
  assert.deepEqual(commitFiles("git add -u && git commit -m x", root), ["a.md", "b.md", "src/c.js"]);
  assert.deepEqual(commitFiles('git commit -am "All tracked"', root), ["a.md", "b.md", "src/c.js"]);
  assert.deepEqual(commitFiles("git commit -m 'Named' -- b.md", root), ["a.md", "b.md"]);
  assert.deepEqual(commitFiles("cd src && git commit -m x c.js", root), ["a.md", "src/c.js"]);
  assert.deepEqual(commitFiles("git commit -F - <<'EOF'\nA message that names b.md\nEOF", root), ["a.md"]);
});
