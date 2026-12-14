# EngStickler

A Claude Code plugin for people who talk to their agent in their own language and keep their technical
documentation in English. EngStickler checks the English that the agent commits: in documents, in documentation
comments and in commit messages. The text must be correct technical English, and it must say exactly what the user
meant.

"Eng" stands for both English and engineering: the plugin covers technical writing only. EngStickler checks
specifications, design documents, guides, READMEs, agent instructions, documentation comments and commit messages.

## How it works

EngStickler checks English when the agent commits. A commit waits until the readers have read the English that
changed since the last check, and the agent has fixed what they found. A push never waits. The readers never read a
draft, and a text that they have read is never sent to them again. The aim is that incorrect English never enters
the history of a repository.

- **Readers.** Reader agents read the English the way a careful native reader would. Each translates it
  into the user's language for meaning, not word for word, without seeing what the writing agent
  intended. Each reports every phrase that can be read two ways, and every phrase a native writer of technical
  English would not use. The reader runs on Sonnet at medium effort. On EngStickler's benchmark of 75 known errors,
  two readers in parallel catch 92% of the errors, and one reader catches 84%.
- **The meaning check.** The writing agent compares each translation with the meaning it intended, and
  rewrites the English where the two differ. The user is never asked to judge a translation.
- **What is read when the agent commits.**

  | Text | Readers | Key that sets their number |
  |---|---|---|
  | the passages of the project's significant documents that no reader has read, whether or not the commit includes the documents | 2, in parallel | `limits.readers` |
  | the documentation comments that the commit adds or changes: `/** */` blocks and docstrings | 1 | `limits.otherReaders` |
  | the commit message, when the readers read other text for the same commit | 1 | `limits.otherReaders` |
  | the sentences that the agent fixed after the readers' findings | 1 | `limits.rereadReaders` |

  In the repository at `~/.claude`, one reader reads the documents, not two. A script, the instant check, also
  checks all these passages immediately for the calques in the calque list of the user's language and for sentences
  longer than `limits.sentenceWords` words.
- **Learning from errors.** Every error the writing agent confirms goes into an error log. At the start of each session, the
  writing agent is warned about the errors it has made most often.

### Significant documents

EngStickler finds the significant documents of a project in the project's own files, so no project needs a list of
them. EngStickler builds the list again each time the agent commits, from three sources:

1. the files that git tracks, or would track, and that match the globs in `docs.include`. By default, these are
   the Markdown files and the JSON files under `specs/`;
2. the instruction files that Claude Code reads, such as `CLAUDE.md`, `AGENTS.md` and the skills and subagents in
   `.claude/`, and the files that they import with `@path`;
3. the Markdown files of the project that an instruction file mentions by a relative path. Here the instruction
   files also include the user's own files in `~/.claude` and those of the installed plugins.

A file that matches `docs.exclude` is never a significant document. Neither is a file outside the project, even
one that a symbolic link inside the project points to. A document whose size, modification time and text have not
changed since its last check is not read again. The command `registry` lists the significant documents, where each
was found and when it was last checked.

### A commit that waits

When a commit waits, the hook that runs before the git command names the chunk files and the readers to start for
each chunk file. A chunk file is a small file that contains the passages for the readers. The chunk files that one
check writes form a batch. Each chunk file also contains the rows of the user's term tables for the terms in its
passages. The readers therefore never read a term file.

The agent runs the readers and waits for their reports. It compares their translations with what it meant, fixes
the English and stages the fixes. It then marks the batch as read with the command that the hook gives, and runs
the commit again. One reader reads each sentence that the agent fixed, in a second, smaller round. A further fix
of such a sentence is accepted without another reading. The command that marks the batch as read must be a
separate command. The hook checks a whole command before it runs, so a command that also contains the commit still
waits.

The agent starts the readers only on the chunk files that EngStickler names, never on its own initiative. A
subagent cannot start the readers, so it leaves a commit that waits to the main agent.

A batch belongs to the repository, not to a session. While a batch opened by one session is open, a commit that
another session makes in the same repository waits. A batch that no session marks as read within `limits.batchHours` hours
after it was opened is discarded. Its passages are then read the next time the agent commits.

EngStickler's hooks never call a model. The hook that runs before a shell command acts only on a command that
contains `git commit`. The hook that runs at the start of a session gives the agent the procedure for running the
readers, and the warnings from the error log.

A change to a file in `~/.claude` reaches the readers only when the agent commits it. `~/.claude` may be a git
repository of its own. In that case, the hook that runs at the start of a session tells the agent to commit each
change there. The hook also lists the files in `~/.claude` that have uncommitted changes.

### What counts as read

A passage is a paragraph, a heading, a list item, a table row, a documentation comment or a JSON string. A passage
is known when it existed before EngStickler first saw its repository, or when the readers have read it. Only
passages that are not known go to the readers. A known paragraph that moves within its file or to another file is
not read again.

- The first time EngStickler sees a repository, the text at HEAD and at the head of every branch becomes known.
  A switch to another branch therefore sends nothing to the readers.
- Each time the agent commits, the passages that other authors added in their commits since the last check become known. Other
  authors are those whose email address differs from the user's `user.email` in git. The text of documents that
  the user committed without the agent is read the next time the agent commits.
- While a merge is not yet committed, the passages that other authors wrote in the merged commits also become known.
- In a repository with no commits, the documents are read at its first commit. When they contain more than
  `limits.baselineWords` words, they become known instead.

## Status

Stage 1: the plugin is built for its author's own use. The `languages/` folder contains a folder for each
of these languages: Russian, Czech, German, Spanish, French and Polish. Only the Russian calque list is
based on errors found in real use. The other lists contain errors commonly made by speakers of those
languages, and are not yet confirmed by errors found in real use.

Stage 2 will add a setup interview that configures the plugin for any language the user speaks, an
assessment of a project's existing documents, and support for published glossaries of technical terms
and for the user's own style rules.

## Install

In Claude Code:

```
/plugin marketplace add non4me/EngStickler
/plugin install engstickler@engstickler-marketplace
```

To run the plugin from a local clone instead, add the clone's folder as a marketplace and enable the
plugin in `~/.claude/settings.json`:

```json
{
  "extraKnownMarketplaces": {
    "engstickler-marketplace": { "source": { "source": "directory", "path": "/path/to/EngStickler" } }
  },
  "enabledPlugins": { "engstickler@engstickler-marketplace": true }
}
```

The plugin needs Node.js 22 or later and git.

The configuration file is `~/.claude/engstickler/config.json`. It must name the user's language by its
code, for example `{"language": "ru"}`. Until it does, EngStickler checks nothing. Every other key is
optional, and the defaults are in `lib/config.mjs`. A list that the configuration file sets replaces the
default list as a whole. A user who sets `docs.exclude`, for example, must repeat in it every default pattern
that should still apply. The same applies to any pattern that a later release adds to the defaults.

The key `docs.include` lists the globs of the significant documents, relative to the root of a repository. The key
`docs.exclude` lists the globs of the files that are never significant documents. The key `docs.articles` lists the
globs of the documents written as articles, whose long sentences the instant check does not report.

The key `projects` gives settings for individual repositories, keyed by the path of the repository's root. A path may
start with `~/`, which stands for the user's home folder. In these settings, `docs.include` replaces the general
`docs.include` list, and `docs.exclude` adds to the general `docs.exclude` list. For example, `{"projects": {"~/.claude": {"docs": {"exclude":
["projects/*/memory/**"]}}}}` leaves the agent's memory files in `~/.claude` out of the check.

The key `terms` lists the user's term files, written as absolute paths or as paths that start with `~/`. A term
file contains markdown tables. The first cell of a row names a term, or several terms separated by `/`, `;` or
`,`. The other cells give the term's rendering in the user's language. Each chunk contains the rows whose terms
occur in its passages as whole words. The last word of a term also matches when it has a common ending: "jobs" matches
"job", and "queries" matches "query". A chunk also contains the text at the top of each file that gives it a
row. That text runs up to the file's first table or its first heading of level 2 or deeper. It can state a
rule for using the file's rows, for example that only some of them are approved.

## Languages

Everything specific to one of the languages users speak is kept in that language's folder,
`languages/<code>/`, and nowhere else:

- `language.json` names the language;
- `calques.json` lists calques and false friends in English written by speakers of that language. Each
  entry gives the form to use instead, an example of the error, and a corrected sentence;
- `stopwords.txt` lists the language's most common function words, if the language is written in the Latin
  alphabet;
- `benchmark/` holds texts with known errors, and the answer key that the readers are measured against;
- `test/` holds what the tests expect of the language, such as sentences that must not be taken for
  English.

Files often contain text in both English and the user's language: for example, a quotation in the
user's language inside an English document. Only the English text goes to the readers. A passage counts as
English only if most of its letters are Latin letters. This condition distinguishes it from a passage in the
user's language if that language uses a non-Latin alphabet. The other conditions depend on whether the
user's language has a `stopwords.txt`:

- If it has one, the passage must contain more English function words than function words of that language.
- If it has none, or if no language is set, email addresses are removed from the passage first. The passage
  then counts as English if it contains an English function word. A passage without one counts as English if
  both of these conditions hold:
  - at least four of its words are plain words;
  - plain words make up at least two thirds of its words.

Here a word is a run of letters and digits. A plain word consists of letters only, has at least two of them,
and contains a vowel: a, e, i, o, u or y. So a short commit message or heading that meets these conditions counts as English, while a
hash or a UUID never does.

The plugin's source code names no language. To add a language, add its folder. Even without a calque list
or a benchmark, English written by speakers of that language is still checked by the readers.

## Commands

`node scripts/es.mjs <command>`:

- `checked [root] [batch]` records that the readers have read the open batch of a repository. Without a root,
  the repository is the one that contains the current folder. With a batch number, the batch is marked only if it
  has that number;
- `pending [root]` lists the open batch and the passages of the significant documents that no reader has read;
- `check <path>...` opens a batch with all the English of the named files, whether or not the readers have read
  it. It is meant for a check that the user asks for;
- `baseline [root]` records the text of a repository as known, unless this has been done already;
- `registry [root]` lists the significant documents, where each was found and when it was last checked;
- `log` appends confirmed errors, read from standard input, to the error log;
- `warnings` prints the warnings given to the writing agent at the start of a session;
- `bench-grade <report>…` grades readers' reports against a benchmark of 75 known errors.

## Tests

`npm test` runs the unit tests (`test/unit.test.mjs`) and the end-to-end tests (`test/e2e.test.mjs`). No
test calls a model.

## License

Apache 2.0. The instant check's writing rules, such as the limit on sentence length, follow the approach of
ASD-STE100 Simplified Technical English. They copy none of the standard's text and claim no compliance with
it.
