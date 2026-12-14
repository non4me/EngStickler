# EngStickler

A Claude Code plugin for people who talk to their agent in their own language and keep their technical
documentation in English. EngStickler checks the English that the agent writes to files and to commit messages.
The text must be correct technical English, and it must say exactly what the user meant.

"Eng" stands for both English and engineering: the plugin covers technical writing only. EngStickler checks
specifications, design documents, guides, READMEs, agent instructions, code comments and commit messages.

## How it works

EngStickler checks English only when the agent writes it to a file in scope, inside or outside a repository,
or in a commit message. The readers never read a draft, and a text that they have read is never sent to them
again. Nothing is read when the agent only reads. The aim is that incorrect English is never saved, so that
nothing needs checking later.

- **Readers.** Reader agents read the English the way a careful native reader would. Each translates it
  into the user's language for meaning, not word for word, without seeing what the writing agent
  intended. Each reports every phrase that can be read two ways, and every phrase a native writer of technical
  English would not use. The reader runs on Sonnet at medium effort. Two readers run in parallel on each chunk,
  and the configuration key `limits.readers` sets their number. On EngStickler's benchmark of 75 known errors, two readers in parallel catch
  92% of the errors, and one reader catches 84%.
- **The meaning check.** The writing agent compares each translation with the meaning it intended, and
  rewrites the English where the two differ. The user is never asked to judge a translation.
- **When the checks run.**

  | Check | Checked by | When |
  |---|---|---|
  | Instant | a script: known calques and over-long sentences | after every edit |
  | Batch | the readers, in parallel, in the background | in a response in which the agent wrote English to a file. They start before the last message, or at the end of the response. |
  | Commit message | the readers, in parallel | before a commit. A commit is also held back until every batch of the session is marked as read. English written earlier in the same response first forms a batch of its own. |

  A push is never held back.
- **Learning from errors.** Every error the writing agent confirms goes into an error log. At the start of each session, the
  writing agent is warned about the errors it has made most often.

EngStickler's hooks in Claude Code never call a model themselves. A hook finds the English text that changed
and writes it to chunk files, small files that contain the changed passages for the readers. The chunks of one
response form a batch. A chunk also contains the rows of the user's term tables for the terms that occur in it.
So the readers never read a term file.

The first time the agent writes English in a response, the hook after the edit or after the command says so,
once. Before its last message in that response, the agent runs the command `open`, which opens the batch and
names its chunk files. The agent starts the readers in the background and then writes the message. So the user
does not wait for the readers, and the message stays the last thing on the screen. A report that a reader sends
while the user has not yet answered is acted on after the user answers.

If the agent has not opened the batch, the hook at the end of the response opens it. The hook then delays the
end of the response once and names the chunk files. When the readers report, the agent fixes what they found and marks
the batch as read.

The agent starts the readers only on the chunk files that EngStickler names, never on its own initiative. So it never starts
them on a draft, on a text it only reads, or on a text it is about to show the user.

A sentence the agent fixed in response to the readers' findings is read once more. A further fix of that sentence is
recorded as read without another reading, so that fixes do not send the text to the readers again and again.

The hooks watch only what the writing agent touches: the files it edits, and the files changed by a
command it runs. The text that already exists in a project is recorded once, the first time a session starts
there. The text the readers have read is recorded too. Only passages that are not yet recorded go to the
readers. So when a script rewrites a whole file but changes one paragraph, only that paragraph goes to the
readers.

A git command such as a checkout, a pull or a merge brings in text that the agent did not write. When such a
command changes a file, only the text that the file has at HEAD is recorded as known. The rest of the file is read as
usual, including the English text that a script run on the same command line writes.

When two sessions run at the same time, each session records the writes that it makes. A command that one session runs
never claims a write that the other session made while the command ran. An edit made with the Edit or Write
tool is an example of such a write.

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
default list as a whole. A user who sets `project.exclude`, for example, must repeat in it every default pattern
that should still apply. The same applies to any pattern that a later release adds to the defaults.

The key `skipDirs` lists folders whose files EngStickler never checks. Each entry is an absolute path, or a
path that starts with `~/`, which stands for the user's home folder. For example,
`{"skipDirs": ["~/AppData/Local/Temp/claude"]}` excludes the scratch scripts that agents write in a
temporary folder. The patterns in `project.exclude` and `user.exclude` cannot exclude such files. Those
patterns are relative to a project or to `~/.claude`, and these files lie outside both.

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

- `open <session>` opens a batch of the English text that the agent has written in the current response and
  that is not yet in a batch. It names the batch's chunk files and how many readers to start on each;
- `checked <session> [batch]...` records that the readers have read the given batches, or every open batch of
  the session when no batch is given;
- `checked-commit <session>` records that a commit message has been read;
- `log` appends confirmed errors, read from standard input, to the error log;
- `warnings` prints the warnings given to the writing agent at the start of a session;
- `pending` lists what the readers have not read yet;
- `bench-grade <report>…` grades readers' reports against a benchmark of 75 known errors.

## Tests

`npm test` runs the unit tests (`test/unit.test.mjs`) and the end-to-end tests (`test/e2e.test.mjs`). No
test calls a model.

## License

Apache 2.0. The instant check's writing rules, such as the limit on sentence length, follow the approach of
ASD-STE100 Simplified Technical English. They copy none of the standard's text and claim no compliance with
it.
