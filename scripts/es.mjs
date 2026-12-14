#!/usr/bin/env node
// EngStickler's commands: checked | pending | check | baseline | registry | log | warnings | bench-grade.
// A command that acts on a repository takes the root of its work tree, or finds it from the current folder.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../lib/config.mjs";
import { languageInfo } from "../lib/languages.mjs";
import { workTreeRoot } from "../lib/git.mjs";
import { passages } from "../lib/extract.mjs";
import { significantDocuments } from "../lib/discover.mjs";
import { loadJournal, closeBatch, unreadDocuments, ensureBaseline, openBatch, readerLines, markReadLines, kindOf, withDepth, isAbandoned } from "../lib/journal.mjs";
import { appendErrors, warnings } from "../lib/log.mjs";
import { useLanguage } from "../lib/extract.mjs";

const env = process.env;
const cfg = loadConfig(env);
useLanguage(cfg.language);
const self = fileURLToPath(import.meta.url);

const readStdin = async () => {
  if (process.stdin.isTTY) return "";
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s;
};

const [cmd, ...args] = process.argv.slice(2);
const numbers = args.filter((a) => /^\d+$/.test(a));
const named = args.filter((a) => !/^\d+$/.test(a));

/**
 * The root of the work tree that contains the path given on the command line. When no path is given, the root of the work
 * tree that contains the current folder.
 */
function rootOf(given) {
  const at = path.resolve(given ?? ".");
  const root = workTreeRoot(fs.existsSync(at) && fs.statSync(at).isFile() ? path.dirname(at) : at);
  if (!root) throw new Error(`EngStickler: ${path.resolve(given ?? ".")} is not inside a git work tree.`);
  return root;
}

switch (cmd) {
  case "checked": {
    const root = rootOf(named[0]);
    console.log(`EngStickler: ${closeBatch(root, numbers[0], env) ? "the batch is" : "no open batch was"} marked as read in ${root}.`);
    break;
  }
  case "pending": {
    const root = rootOf(named[0]);
    const { batch } = loadJournal(root, env);
    if (batch) console.log(`Batch ${batch.n} of session ${batch.session} is open${isAbandoned(batch, cfg) ? " and abandoned" : ""}: ${batch.passages.length} passage(s).`);
    const { pending } = unreadDocuments(root, cfg, env);
    for (const f of pending) console.log(`${f.rel}: ${f.passages.length} unread passage(s)`);
    if (!pending.length) console.log("No significant document has an unread passage.");
    break;
  }
  case "check": {
    // Opens a batch with every passage of the named files, read or not, for a reading that the user asks for.
    if (!named.length) throw new Error("usage: es.mjs check <path>...");
    const root = rootOf(named[0]);
    if (loadJournal(root, env).batch) throw new Error(`EngStickler: a batch is already open in ${root}. Mark it as read first.`);
    const files = named
      .map((p) => path.resolve(p))
      .map((abs) => ({ path: abs, rel: path.relative(root, abs).replace(/\\/g, "/"), kind: kindOf(abs) }))
      .filter((f) => f.kind && fs.existsSync(f.path))
      .map((f) => ({ ...f, passages: passages(fs.readFileSync(f.path, "utf8"), f.kind) }))
      .filter((f) => f.passages.length);
    if (!files.length) {
      console.log("EngStickler: the named files contain no English to read.");
      break;
    }
    const batch = openBatch(root, "check", [{ name: "documents", readers: cfg.limits.readers, files: withDepth(files, []) }], cfg, env);
    const lines = [
      `EngStickler: batch ${batch.n} holds the English of the named files.`,
      ...readerLines(batch.groups, { root, language: languageInfo(cfg.language).name }),
      ...markReadLines(self, root, batch.n, "When the readers have reported and the findings are fixed, mark the batch as read with:"),
    ];
    console.log(lines.join("\n"));
    break;
  }
  case "baseline": {
    const root = rootOf(named[0]);
    const note = ensureBaseline(root, cfg, env);
    console.log(note || `EngStickler: the baseline of ${root} was recorded on ${new Date(loadJournal(root, env).baselineAt).toISOString()}.`);
    break;
  }
  case "registry": {
    const root = rootOf(named[0]);
    const { files } = loadJournal(root, env);
    for (const [rel, sources] of significantDocuments(root, cfg, env)) {
      const entry = files[rel];
      console.log(`${rel}\t${[...sources].join(", ")}\t${entry?.checkedAt ?? "not checked yet"}`);
    }
    break;
  }
  case "log": {
    const entries = JSON.parse((await readStdin()) || "[]");
    const project = path.basename(workTreeRoot(process.cwd()) ?? process.cwd());
    const n = appendErrors(Array.isArray(entries) ? entries : [entries], { project, env });
    console.log(`EngStickler: ${n} error(s) logged.`);
    break;
  }
  case "warnings": {
    console.log(warnings(Number(args[0]) || cfg.limits.warnings, env) || "No errors logged yet.");
    break;
  }
  case "bench-grade": {
    if (!cfg.language) throw new Error("no language is set in the configuration");
    const { gradeFiles } = await import("../lib/bench.mjs");
    console.log(gradeFiles(args, cfg.language));
    break;
  }
  default:
    console.log(
      "usage: es.mjs checked [root] [batch] | pending [root] | check <path>... | baseline [root] | registry [root] | log | warnings [n] | bench-grade <report>...",
    );
    process.exitCode = 1;
}
