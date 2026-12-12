// The rows of the user's term files that a chunk needs. A term file contains markdown tables in which the first cell
// of each row names a term. A chunk carries the rows whose terms occur in its passages, so the readers never read a
// term file. Above a file's rows, it carries the text at the top of that file, which can state how to use the rows.
import fs from "node:fs";
import { expandHome } from "./config.mjs";

/** The term files that the configuration names and that exist. */
export const termFiles = (cfg, env = process.env) => (cfg.terms ?? []).map((t) => expandHome(t, env)).filter((t) => fs.existsSync(t));

// A table row split into its cells at every unescaped pipe.
const cells = (row) =>
  row
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim());

// A separator cell holds one or more dashes, with an optional colon at either end, as GitHub's tables allow.
const isSeparator = (row) => cells(row).every((c) => /^:?-+:?$/.test(c));

/**
 * The tables of a markdown text, each with its header row, its separator row, its data rows and the index of its first
 * line.
 */
export function tables(text) {
  const out = [];
  let block = [];
  let start = 0;
  const flush = () => {
    if (block.length >= 2 && isSeparator(block[1])) out.push({ header: block[0], separator: block[1], rows: block.slice(2), start });
    block = [];
  };
  text.split(/\r?\n/).forEach((line, i) => {
    if (!/^\s*\|/.test(line)) return flush();
    if (!block.length) start = i;
    block.push(line.trim());
  });
  flush();
  return out;
}

/**
 * The text at the top of a term file, up to its first table or its first heading of level 2 or deeper. This text can
 * state how to use the file's rows.
 */
export function preambleOf(text) {
  const lines = text.split(/\r?\n/);
  const heading = lines.findIndex((l) => /^ {0,3}#{2,6}(\s|$)/.test(l));
  const table = tables(text)[0]?.start ?? -1;
  const end = Math.min(...[heading, table, lines.length].filter((i) => i >= 0));
  return lines.slice(0, end).join("\n").trim();
}

/**
 * The terms that a row's first cell names. The cell may name several terms, separated by "/", ";" or ",". Backticks,
 * bold markers and parenthetical remarks, such as "(formerly sweep)", are not part of a term.
 */
export const termsOf = (row) =>
  cells(row)[0]
    .replace(/`|\*\*|__/g, "")
    .replace(/\([^)]*\)/g, " ")
    .split(/[/;,]/)
    .map((t) => t.trim())
    .filter(Boolean);

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The endings that the last word of a term may take in a text: "jobs" for "job", "walked" for "walk".
const ENDING = "(?:s|es|'s|’s|d|ed|ing)?";

/**
 * Whether a term occurs in a text as whole words, regardless of case. The term's last word may take an ending. A term
 * that ends in "y" may also take "ies" or "ied" in place of the "y", as "queries" does for "query".
 */
export const occurs = (term, text) => {
  const t = term.trim();
  const words = (s) => escape(s).replace(/\s+/g, "\\s+");
  const body = /y$/i.test(t) ? `${words(t.slice(0, -1))}(?:y${ENDING}|ies|ied)` : `${words(t)}${ENDING}`;
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, "iu").test(text);
};

/**
 * The section titled `## Terms` that goes at the top of a chunk whose passages are `text`. It contains the rows of the term files
 * whose terms occur in the text, each table's rows under its header row. A file that gives at least one row also gives
 * the text at its top, above its rows. The section is "" when no row matches.
 */
export function termsSection(text, files) {
  const groups = [];
  for (const file of files) {
    let content;
    try {
      content = fs.readFileSync(file, "utf8");
    } catch {
      continue; // A term file that cannot be read gives no rows.
    }
    const own = [];
    for (const t of tables(content)) {
      const rows = t.rows.filter((r) => termsOf(r).some((term) => occurs(term, text)));
      if (rows.length) own.push([t.header, t.separator, ...rows].join("\n"));
    }
    if (!own.length) continue;
    const preamble = preambleOf(content);
    groups.push(...(preamble ? [preamble] : []), ...own);
  }
  return groups.length ? `## Terms\n\n${groups.join("\n\n")}\n\n` : "";
}
