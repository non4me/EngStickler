# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repository is

EngStickler is a Claude Code plugin for users who talk to their agent in a language other than English. It checks
the English that the agent commits: in documents, in documentation comments and in commit messages. `README.md`
describes the behaviour that users see. This file describes how the code produces that behaviour.

## Commands

The plugin has no build step, no linter and no dependencies. It needs Node.js 22 or later and git.

- `npm test` runs every test in `test/unit.test.mjs` and `test/e2e.test.mjs`. It takes about 20 seconds.
- `node --test --test-name-pattern="<regex>" test/e2e.test.mjs` runs only the tests whose names match the pattern.
- `node scripts/es.mjs <command>` runs one of the commands that the agent uses. `README.md` lists them.
- `node scripts/es.mjs bench-grade <report>...` grades readers' reports against `languages/<code>/benchmark/`.

No test calls a model.

## How a check runs

The two hooks in `hooks/hooks.json`, `session-start` and `pre-bash`, run `scripts/hook.mjs` with the name of their
event. A hook never calls a model.

- `session-start` records as known the text of the project's repository, and the text of `~/.claude` if that folder
  is a repository. It does so the first time EngStickler sees each of them. It also gives the agent the procedure for
  running the readers and acting on their reports. When `~/.claude` is a repository of its own, the hook tells the
  agent to commit each change there. It also names the files there that have uncommitted changes.
- `pre-bash` runs before every Bash or PowerShell command. It passes the command to `gate` in `lib/gate.mjs`, which
  acts only on a command that contains `git commit`. When the commit must wait, the hook denies the command, and its
  reason names the chunk files and the readers to start on each.

Each reader is an instance of the subagent defined in `agents/reader.md`. `hook.mjs` does nothing for any other
event. A session that started with the `hooks.json` of an earlier version still sends such events.

The central idea is the set of known passages. A passage is a paragraph, a heading, a list item, a table row, a
documentation comment or a JSON string. A documentation comment is a `/** */` block or a docstring in code. A passage is known when it existed before EngStickler first saw its
repository, or when the readers have read it. Only passages that are not known go to the readers. A passage is
identified by a hash of its text after its whitespace is collapsed. A known paragraph that moves within its file
or to another file is therefore not read again.

`gate` decides whether a commit may proceed:

1. `commitPlan` in `lib/git.mjs` finds the files that the commit includes.
2. `ensureBaseline` in `lib/journal.mjs` records as known the text at HEAD and at every branch head, the first time
   it sees the repository. `absorbOtherAuthors` records as known the passages that authors other than the user
   committed since the checkpoint. The user is the author whose email address is the value of `user.email` in git.
3. `unreadDocuments` gathers the passages that are not known from the significant documents. These are the
   documents that `significantDocuments` in `lib/discover.mjs` finds, as `README.md` describes. The gate adds the
   documentation comments that the commit adds or changes, and the passages of the commit message. A comment that one
   of the commit's files already has at HEAD is not read.
4. `withDepth` gives each passage the number of successive fixes that led to it. A passage counts as a fix of a
   passage that the readers read in the same file when the two are similar enough. Two passages are similar enough
   when their shared distinct words make up at least half of the distinct words in the two passages combined.
   A fix gets a depth one greater than the greatest depth among the passages that it fixes.
5. The passages whose depth exceeds `limits.rereads` become known without being read. When no other passage
   remains and the message is not a fix, the commit proceeds and its message is not read.
6. Otherwise `openBatch` writes the passages to chunk files in three groups: the documents, the documentation
   comments together with the commit message, and the fixes. Each group has its own number of readers. The commit waits until the agent runs `es.mjs checked`, and
   `closeBatch` then adds the batch's passages to the known ones.

## Shared state

All state lives in `~/.claude/engstickler/`, the folder that also contains the user's `config.json`. Each
repository has a journal in `projects/<id>.json`, with its open batch, its checkpoint and the last 200 passages
that the readers have read. The checkpoint is the commit at HEAD when the gate last let a commit proceed. A batch belongs to a repository, so several sessions can use the same journal. For
this reason, `lib/store.mjs` follows two rules for a shared file:

- It changes the file only after it has created a lock file for it.
- It writes the new content to a temporary file, and then renames the temporary file to the target file.

When you add a new kind of shared file to `~/.claude/engstickler/`, the code that writes such a file must follow
both rules.

## Rules the code follows

- **An error in a hook never stops the user's work.** `hook.mjs` catches every error that `main` throws, prints
  it to stderr and exits with code 0.
- **The source code mentions no language by name.** Everything specific to a language is in `languages/<code>/`.
  A unit test checks the files in `lib/`, `scripts/`, `hooks/` and `agents/`, the manifests and `package.json`.
  The test fails if one of them mentions a language by name, or contains a path or a file name with a language's
  code.
- **Text that git brings in is not read.** The baseline covers every branch head, so a checkout brings in no text
  for the readers.
  `absorbOtherAuthors` covers the commits of other authors that a pull or a merge brings in.
- **A path in a command for the agent is quoted for the agent's shell.** `markReadLines` and `commandLines` in
  `lib/journal.mjs` quote it. A command for the agent never names es.mjs by a relative path.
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
- When the plugin is enabled, it also checks this repository. Its readers read the significant documents and the
  documentation comments that the agent commits here.
- A reader reads the project's `CLAUDE.md` and `README.md` to learn what the project is. Keep both files
  accurate.
- Most work is committed directly to `main`.
- The version is in both `package.json` and `.claude-plugin/plugin.json`. A release must change both.
- Each commit message starts with `EngStickler:`, followed by a one-sentence statement of the change.
- The design and the decisions behind it are in `.ai_docs/design.md`. `.ai_docs/` is not committed, so the
  folder exists only in the author's clone.
