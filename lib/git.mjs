// Recognising a commit in a shell command, finding the commit's message, and reading what a repository contains.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const BASH_HEREDOC = /<<-?\s*(['"]?)(\w+)\1[^\n]*\r?\n([\s\S]*?)\r?\n[ \t]*\2[ \t]*(?=\r?\n|$)/g;
const PS_HERESTRING = /@(['"])\r?\n([\s\S]*?)\r?\n\1@/g;

/**
 * The command with each heredoc body and each PowerShell here-string replaced by a placeholder, and the
 * bodies by placeholder: their text must never read as a command.
 */
function lift(cmd) {
  const bodies = [];
  const keep = (body) => `\u0000H${bodies.push(body) - 1}\u0000`;
  const out = cmd.replace(BASH_HEREDOC, (_, _q, _tag, body) => `<<${keep(body)}`).replace(PS_HERESTRING, (_, _q, body) => keep(body));
  return { cmd: out, bodies };
}

const unlift = (s, bodies) => s.replace(/\u0000H(\d+)\u0000/g, (_, i) => bodies[Number(i)]);

/** Splits a command line into its simple commands, each as a list of words with quotes resolved. */
function simpleCommands(cmd) {
  const cmds = [];
  let words = [];
  let word = null;
  const end = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCmd = () => {
    end();
    if (words.length) cmds.push(words);
    words = [];
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === "'") {
      const j = cmd.indexOf("'", i + 1);
      word = (word ?? "") + cmd.slice(i + 1, j < 0 ? cmd.length : j);
      i = j < 0 ? cmd.length : j;
    } else if (c === '"') {
      let s = "";
      let j = i + 1;
      for (; j < cmd.length && cmd[j] !== '"'; j++) {
        if (cmd[j] === "\\" && /["\\$`]/.test(cmd[j + 1] ?? "")) s += cmd[++j];
        else if (cmd[j] === "`" && /["`$]/.test(cmd[j + 1] ?? "")) s += cmd[++j];
        else s += cmd[j];
      }
      word = (word ?? "") + s;
      i = j;
    } else if (c === ";" || c === "\n" || c === "|" || c === "&" || c === "(" || c === ")") {
      endCmd();
    } else if (/\s/.test(c)) end();
    else word = (word ?? "") + c;
  }
  endCmd();
  return cmds;
}

/**
 * A folder named in a command, as a path that Node can resolve. The shell reads `~` as the home folder, and Git Bash on
 * Windows writes the drive D: as `/d`. A relative path is taken relative to `base`, the folder that an earlier `cd` on
 * the same command line changed to.
 */
function shellDir(word, base) {
  if (!word) return base;
  let dir = word.replace(/^~(?=$|[\\/])/, process.env.HOME || os.homedir());
  if (process.platform === "win32") dir = dir.replace(/^\/([a-zA-Z])(?=$|\/)/, (_, d) => `${d.toUpperCase()}:`);
  return base && !path.isAbsolute(dir) ? path.join(base, dir) : dir;
}

/** The git invocations of a command line: each with its options before the subcommand, the subcommand and its arguments. */
function gitCalls(cmdLine) {
  const { cmd, bodies } = lift(cmdLine);
  const calls = [];
  let cdDir = null;
  for (const words of simpleCommands(cmd)) {
    let i = 0;
    while (i < words.length && /^\w+=/.test(words[i])) i++;
    const exe = words[i];
    if (exe === "cd" || exe === "Set-Location" || exe === "pushd") {
      cdDir = shellDir(words[i + 1] ?? "~", cdDir);
      continue;
    }
    if (!/^(git|git\.exe|.*[\\/]git(\.exe)?)$/.test(exe ?? "")) continue;
    i++;
    let dir = cdDir;
    while (i < words.length && words[i].startsWith("-")) {
      if (words[i] === "-C") dir = shellDir(words[i + 1], dir);
      i += ["-C", "-c", "--git-dir", "--work-tree"].includes(words[i]) ? 2 : 1;
    }
    calls.push({ sub: words[i], args: words.slice(i + 1).map((w) => unlift(w, bodies)), dir, bodies });
  }
  return calls;
}

export const isCommit = (cmd) => gitCalls(cmd).some((c) => c.sub === "commit");

/**
 * The message a `git commit` call gives: `{message}`; `{message: null}` when it names none (it opens an editor
 * or reuses a message); `{unreadable: true}` when it names one this parser cannot read.
 */
export function commitMessage(cmdLine, cwd = ".") {
  const call = gitCalls(cmdLine).find((c) => c.sub === "commit");
  if (!call) return { message: null };
  const parts = [];
  let named = false;
  const a = call.args;
  for (let i = 0; i < a.length; i++) {
    const w = a[i];
    let value = null;
    let file = null;
    if (/^-[a-zA-Z]*m$/.test(w) && !w.startsWith("--")) value = a[++i];
    else if (/^-m./.test(w)) value = w.slice(2);
    else if (w === "--message") value = a[++i];
    else if (w.startsWith("--message=")) value = w.slice(10);
    else if (w === "-F" || w === "--file") file = a[++i];
    else if (/^-F./.test(w)) file = w.slice(2);
    else if (w.startsWith("--file=")) file = w.slice(7);
    else continue;
    named = true;
    if (file === "-") {
      const here = a.find((x) => x.startsWith("<<"));
      value = here ? here.slice(2) : null;
    } else if (file) {
      try {
        value = fs.readFileSync(path.resolve(cwd, call.dir ?? ".", file), "utf8");
      } catch {
        value = null;
      }
    }
    if (value !== null && value !== undefined) {
      const sub = value.match(/^\$\(cat\s*<<([\s\S]*)\)\s*$/);
      parts.push((sub ? sub[1] : value).trim());
    }
  }
  const message = parts.filter(Boolean).join("\n\n");
  if (named && !message) return { unreadable: true };
  return { message: message || null };
}

const git = (root, args, opts = {}) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 1 << 30, ...opts });

/** The root of the git work tree that contains `dir`, or null outside any work tree. */
export function workTreeRoot(dir) {
  const r = git(dir, ["rev-parse", "--show-toplevel"]);
  return r.status === 0 && r.stdout.trim() ? path.resolve(r.stdout.trim()) : null;
}

/** The commit at HEAD, or null in a repository with no commits. */
export function headCommit(root) {
  const r = git(root, ["rev-parse", "--verify", "-q", "HEAD"]);
  return r.status === 0 ? r.stdout.trim() : null;
}

/** The commits at the heads of the local branches. */
export const branchHeads = (root) => [...new Set(git(root, ["for-each-ref", "--format=%(objectname)", "refs/heads"]).stdout.split("\n").filter(Boolean))];

/** The email address that git puts on the user's commits in this repository. */
export const userEmail = (root) => git(root, ["config", "user.email"]).stdout.trim().toLowerCase();

/**
 * The text of each named object, keyed by its name. A name is "<commit>:<path>", or ":<path>" for the version in the
 * index. A name with no object, such as a path that the commit does not contain, is left out.
 */
export function blobs(root, names) {
  const out = new Map();
  if (!names.length) return out;
  const r = spawnSync("git", ["-C", root, "cat-file", "--batch"], { input: names.map((n) => `${n}\n`).join(""), maxBuffer: 1 << 30 });
  const buf = r.stdout ?? Buffer.alloc(0);
  // Each answer is a line "<sha> <type> <size>" followed by the object's bytes and a newline, or a line "<name> missing".
  let at = 0;
  for (const name of names) {
    const end = buf.indexOf(10, at);
    if (end < 0) break;
    const head = buf.toString("utf8", at, end).match(/^[0-9a-f]+ (\w+) (\d+)$/);
    at = end + 1;
    if (!head) continue;
    const size = Number(head[2]);
    if (head[1] === "blob") out.set(name, buf.toString("utf8", at, at + size));
    at += size + 1;
  }
  return out;
}

/**
 * The commits reachable from `until` but not from `since`, oldest first. `until` is HEAD by default. Each commit comes
 * with its author's email address in lower case, its first parent, and the paths that it changed relative to that parent. A merge commit is left out,
 * because each commit that it brings in is listed on its own. With no `since`, the list is empty.
 */
export function commitsSince(root, since, until = "HEAD") {
  if (!since) return [];
  const r = git(root, ["-c", "core.quotePath=false", "log", "--reverse", "--no-merges", "--format=%x00%H %P%x09%ae", "--name-only", `${since}..${until}`]);
  if (r.status !== 0) return [];
  return r.stdout
    .split("\0")
    .filter(Boolean)
    .map((rec) => {
      const [first, ...paths] = rec.split("\n");
      const [ids, email = ""] = first.split("\t");
      const [sha, parent = null] = ids.split(" ");
      return { sha, parent, email: email.trim().toLowerCase(), paths: paths.filter(Boolean) };
    });
}

/** The paths of the files in a commit's tree. */
export const treeFiles = (root, commit) => git(root, ["ls-tree", "-r", "-z", "--name-only", commit]).stdout.split("\0").filter(Boolean);

// The options of `git commit` that take a value. When the value is not attached to the option, it is the next word.
const COMMIT_VALUE_SHORT = "mFCct";
const COMMIT_VALUE_LONG = ["--message", "--file", "--author", "--date", "--reuse-message", "--reedit-message", "--fixup", "--squash", "--template", "--cleanup", "--trailer", "--pathspec-from-file"];

/**
 * Finds what the first `git commit` of a command line would commit. The value is `null` when the command line contains
 * no commit, or when the commit runs outside a git work tree.
 * - `root` is the root of the work tree.
 * - `staged` lists the files that are staged when the function runs.
 * - `byCommand` lists the files that the command line itself stages:
 *   - the files named by an earlier `git add` in the same command line;
 *   - the tracked files whose working-tree version differs from the index, if the commit uses the `-a` option;
 *   - the files named by a pathspec of the commit.
 * Every path is relative to the root of the work tree.
 */
export function commitPlan(cmdLine, cwd = ".") {
  const calls = gitCalls(cmdLine);
  const at = calls.findIndex((c) => c.sub === "commit");
  if (at < 0) return null;
  const commit = calls[at];
  const dirOf = (c) => path.resolve(cwd, c.dir ?? ".");
  const root = workTreeRoot(dirOf(commit));
  if (!root) return null;
  const list = (dir, args) => git(dir, ["-c", "core.quotePath=false", ...args]).stdout.split("\0").filter(Boolean);
  const staged = list(root, ["diff", "--cached", "--name-only", "-z"]);
  const byCommand = new Set();
  const take = (dir, args) => list(dir, args).forEach((f) => byCommand.add(f));

  for (const add of calls.slice(0, at).filter((c) => c.sub === "add")) {
    const paths = add.args.filter((w) => !w.startsWith("-"));
    const all = add.args.some((w) => w === "-A" || w === "--all");
    const tracked = add.args.some((w) => w === "-u" || w === "--update");
    if (tracked) take(dirOf(add), ["ls-files", "-z", "--full-name", "--modified", "--", ...paths]);
    else if (all || paths.length) take(dirOf(add), ["ls-files", "-z", "--full-name", "--modified", "--others", "--exclude-standard", "--", ...paths]);
  }

  const paths = [];
  let all = false;
  const a = commit.args;
  for (let i = 0; i < a.length; i++) {
    const w = a[i];
    if (w === "--") {
      paths.push(...a.slice(i + 1));
      break;
    }
    if (w === "--all") all = true;
    else if (COMMIT_VALUE_LONG.includes(w)) i++;
    else if (/^-[a-zA-Z]+$/.test(w)) {
      // In a group of combined short options such as `-am`, the first option that takes a value consumes the rest of
      // the word as its value. When that option is the last letter of the word, its value is the next word.
      for (let k = 1; k < w.length; k++) {
        if (w[k] === "a") all = true;
        if (COMMIT_VALUE_SHORT.includes(w[k])) {
          if (k === w.length - 1) i++;
          break;
        }
      }
    } else if (!w.startsWith("-") && !w.startsWith("<<")) paths.push(w);
  }
  if (all) take(root, ["diff", "--name-only", "-z"]);
  if (paths.length) take(dirOf(commit), ["ls-files", "-z", "--full-name", "--", ...paths]);
  return { root, staged, byCommand: [...byCommand].sort() };
}

/** The files that the first `git commit` of a command line would commit, as `commitPlan` finds them, or `null`. */
export function commitFiles(cmdLine, cwd = ".") {
  const plan = commitPlan(cmdLine, cwd);
  return plan && [...new Set([...plan.staged, ...plan.byCommand])].sort();
}

/** The tracked files whose working-tree version differs from the version in the index, as paths relative to the root of the work tree. */
/** Whether `dir` is the top folder of a git work tree, and not a folder inside one. */
export function isRepoRoot(dir) {
  const r = git(dir, ["rev-parse", "--show-prefix"]);
  return r.status === 0 && r.stdout.trim() === "";
}

/** Whether the repository has a remote. */
export const hasRemote = (root) => git(root, ["remote"]).stdout.trim() !== "";

/** The tracked files that have uncommitted changes, whether staged or not, and the untracked files that git does not ignore. */
export function uncommittedFiles(root) {
  const records = git(root, ["-c", "core.quotePath=false", "status", "--porcelain", "-z", "--untracked-files=all"]).stdout.split("\0");
  const files = [];
  for (let i = 0; i < records.length; i++) {
    if (records[i].length < 4) continue;
    files.push(records[i].slice(3));
    // A renamed or copied file is followed by a record with its original path.
    if ("RC".includes(records[i][0])) i++;
  }
  return files;
}

export const unstagedFiles = (root) => git(root, ["-c", "core.quotePath=false", "diff", "--name-only", "-z"]).stdout.split("\0").filter(Boolean);
