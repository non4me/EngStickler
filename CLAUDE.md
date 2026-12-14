# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repository is

EngStickler is a Claude Code plugin for users who talk to their agent in a language other than English. It checks
the English that the agent writes to files and to commit messages. `README.md` describes the behaviour that users
see. This file describes how the code produces that behaviour.

## Commands

The plugin has no build step, no linter and no dependencies. It needs Node.js 22 or later and git.

- `npm test` runs every test in `test/unit.test.mjs` and `test/e2e.test.mjs`. It takes about 20 seconds.
- `node --test --test-name-pattern="<regex>" test/e2e.test.mjs` runs only the tests whose names match the pattern.
- `node scripts/es.mjs <command>` runs one of the commands that the agent uses. `README.md` lists them.
- `node scripts/es.mjs bench-grade <report>...` grades readers' reports against `languages/<code>/benchmark/`.

No test calls a model.

## How a check runs

Every hook in `hooks/hooks.json` runs `scripts/hook.mjs` with the name of its event. A hook never calls a model.
It finds the English that changed, writes it to chunk files and tells the agent which readers to start. The
chunk files of one response form a batch. Each
reader is an instance of the subagent defined in `agents/reader.md`.

Each event does one part of the work:

- `session-start` records as known the existing text of a project, and of `~/.claude`, the first time a session
  starts in each of them. It also gives the agent the procedure for starting the readers and acting on their
  reports.
- `pre-edit` records as known the text that a file has before the agent first edits it.
- `post-edit` runs the instant check in `lib/instant.mjs`. It also tells the agent to open a batch, once per
  response.
- `pre-bash` records the time at which a command starts. It denies a commit while a batch is open. It also
  denies a commit whose message the readers have not read.
- `post-bash` finds the files that the command changed, from `git status` and modification times.
- `stop` opens a batch if the agent has not opened one. It delays the end of a response at most once.

The central idea is the set of known passages. A passage is a paragraph, a heading, a list item, a table row, a
code comment or a JSON string. A passage is known when it existed before the agent wrote to the file that
contains it, or when the readers have read it. Only passages that are not known go to the readers. A passage is
identified by a hash of its text after its whitespace is collapsed. A known paragraph that moves within its file
or to another file is therefore not read again.

`lib/pending.mjs` turns the passages that are not known into a batch:

1. `collectPending` gathers these passages from the files that the session touched.
2. `withDepth` gives each passage the number of successive fixes that led to it. A passage counts as a fix of a
   passage that the readers saw in the same file when the two are similar enough. Two passages are similar
   enough when their shared distinct words make up at least half of the distinct words in the two passages
   combined.
3. `prepareBatch` records as known, without reading them, the passages whose depth exceeds `limits.rereads`. It
   writes the other passages to chunk files.
4. `closeBatches` runs when the agent marks a batch as read, and adds the batch's passages to the known ones.

## Shared state

All state lives in `~/.claude/engstickler/`, the folder that also contains the user's `config.json`. Several
sessions can use this folder at the same time. For this reason, `lib/store.mjs` follows two rules for a shared
file:

- It changes the file only after it has created a lock file for it.
- It writes the new content to a temporary file, and then renames the temporary file to the target file.

When you add a new kind of shared file to `~/.claude/engstickler/`, the code that writes such a file must follow
both rules.

`writes.json` records which session wrote to each file most recently. Without this record, an edit that one
session makes while another session's command runs could be attributed to that command's session. In the
author's clone, `.ai_docs/open-work.md` lists the cases in which this record can still attribute a write to the
wrong session.

## Rules the code follows

- **An error in a hook never stops the user's work.** `hook.mjs` catches every error that `main` throws, prints
  it to stderr and exits with code 0.
- **The source code mentions no language by name.** Everything specific to a language is in `languages/<code>/`.
  A unit test checks the files in `lib/`, `scripts/`, `hooks/` and `agents/`, the manifests and `package.json`.
  The test fails if one of them mentions a language by name, or contains a path or a file name with a language's
  code.
- **Text that git brings in is not read.** After a checkout, pull or merge, `absorbHead` records each changed
  file's text at HEAD as known. The regular expression `IMPORTS_TEXT` in `hook.mjs` matches every git command
  treated this way.
- **A push is never held back.** Only a commit waits for the readers.

## Tests

Every test is isolated from the user's actual state and git configuration. A test sets `ENGSTICKLER_HOME`,
`ENGSTICKLER_USER_HOME`, `GIT_CONFIG_GLOBAL` and `GIT_CONFIG_NOSYSTEM`, and runs in a temporary git repository.

The end-to-end tests run `hook.mjs` and `es.mjs` as separate processes. As Claude Code does, they pass the
hook's input as JSON on standard input. A test fails if a hook writes anything to stderr. Many of these tests
check the exact wording of the messages that the hooks give the agent. Changing a message may therefore require
changing a test.

## Working in this repository

- The code is ES modules in `.mjs` files, and it uses only Node's built-in modules.
- Code comments are complete English sentences, as in the existing code.
- When the plugin is installed from this clone's folder, the current session's hooks run the code in this
  working copy. A change to `scripts/` or `lib/` takes effect at the next tool call. A syntax error in either
  folder stops every check until it is fixed.
- When the plugin is enabled, it also checks this repository. Its readers read the Markdown files and the code
  comments that the agent writes here.
- A reader reads the project's `CLAUDE.md` and `README.md` to learn what the project is. Keep both files
  accurate.
- Most work is committed directly to `main`.
- The version is in both `package.json` and `.claude-plugin/plugin.json`. A release must change both.
- Each commit message starts with `EngStickler:`, followed by a one-sentence statement of the change.
- The design and the decisions behind it are in `.ai_docs/design.md`. `.ai_docs/` is not committed, so the
  folder exists only in the author's clone.
