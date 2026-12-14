#!/usr/bin/env node
// The single entry point for EngStickler's hooks: session-start | pre-bash.
// A hook never calls a model. The session start gives the agent the procedure, and the hook before a shell command
// makes a commit wait until the readers have read the English that changed.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, stateDir, claudeDir } from "../lib/config.mjs";
import { languageInfo, listLanguages } from "../lib/languages.mjs";
import { workTreeRoot, isRepoRoot, hasRemote, uncommittedFiles } from "../lib/git.mjs";
import { ensureBaseline, commandLines } from "../lib/journal.mjs";
import { gate } from "../lib/gate.mjs";
import { useLanguage } from "../lib/extract.mjs";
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

function procedure() {
  const lines = [
    `EngStickler checks the English that you commit for this user, who talks to you in ${lang.name}.`,
    `Write English that says what the user means; never translate word for word from ${lang.name}.`,
    "",
    'When a message that begins "EngStickler:" makes a commit wait:',
    "1. Run the readers `engstickler:reader` that the message names, in the foreground, all at the same time, and wait for their reports.",
    `2. Compare each reader's ${lang.name} translation with what you meant. Where they agree, keep the English. ` +
      "Where they differ, or where a reader reports a phrase that reads two ways or that a native writer would not use, rewrite the English. " +
      "Search for each flagged phrase in the other files that EngStickler checks, and fix every occurrence.",
    "3. Never change the meaning the user intended without the user's agreement: propose such a change instead. " +
      "You may reject a finding you judge to be a false alarm, but give your reason.",
    ...(commandLines(
      `4. Log every error you confirmed: pipe a JSON array of objects with the keys "phrase", "correction", ` +
        `"kind" (calque, collocation, ambiguity or grammar), "file" and "check" ("commit") to:`,
      ["node", { path: es }, "log"],
    ) ?? []),
    "5. Stage your fixes, mark the batch as read with the command that the message gives, and run the commit again.",
    "Run the readers only on the chunk files that EngStickler names.",
    "In your answer to the user, say in one short line what was fixed. Do not show the findings.",
  ];
  const w = warnings(cfg.limits.warnings, env);
  if (w) lines.push("", "Errors previously found in English written for this user. Avoid them:", w);
  return lines.join("\n");
}

// A change in ~/.claude reaches the readers only through a commit there, so the agent is told to commit it.
function claudeRepoNote() {
  const dir = claudeDir(env);
  if (!isRepoRoot(dir)) return "";
  const lines = [
    `${dir} is a git repository. After you change a file in it that the repository tracks or would track, commit ` +
      "the change there, so that EngStickler reads its English.",
  ];
  if (!hasRemote(dir)) lines.push("The repository has no remote, so there is nothing to push.");
  const files = uncommittedFiles(dir);
  const shown = files.slice(0, 10).join(", ") + (files.length > 10 ? `, and ${files.length - 10} more` : "");
  if (files.length) lines.push(`These files in it have changes that are not committed. Commit them: ${shown}.`);
  return lines.join(" ");
}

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

  if (event === "session-start") {
    // The text that the project and ~/.claude have before the agent writes becomes known the first time.
    const roots = [workTreeRoot(cwd), workTreeRoot(claudeDir(env))].filter(Boolean);
    const notes = [...new Set(roots)].map((root) => ensureBaseline(root, cfg, env)).filter(Boolean);
    const context = [procedure(), claudeRepoNote(), ...notes].filter(Boolean).join("\n\n");
    return print({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } });
  }

  if (event === "pre-bash") {
    const shell = input.tool_name === "PowerShell" ? "powershell" : "bash";
    const result = gate({ command: input.tool_input?.command ?? "", cwd, sessionId: id, cfg, env, es, language: lang, shell });
    if (!result?.deny) return;
    return print({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: result.deny } });
  }
  // Any other event comes from a session that started with the hooks of an earlier version, and has nothing to do.
}

main().catch((e) => {
  // A fault in EngStickler must never stop the user's work: report it and let the action proceed.
  process.stderr.write(`EngStickler hook error: ${e?.stack ?? e}\n`);
  process.exit(0);
});
