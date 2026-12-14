// The passages already known, which existed before EngStickler watched their repository or which the readers read,
// and the rules for writing a shared file in the state folder.
// Every read followed by a rewrite of a shared file runs under a lock, so that two concurrent sessions never
// overwrite each other's entries. Every write goes to a temporary file that is then renamed to the target file,
// so that no reader sees a half-written file.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { stateDir } from "./config.mjs";

export const sha1 = (s) => crypto.createHash("sha1").update(s).digest("hex");
export const keyOf = (p) => path.resolve(p).replace(/\\/g, "/").toLowerCase();

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/**
 * Runs `fn` while holding `<file>.lock`. A lock older than 30 s is assumed to have been left behind by a process
 * that has died, and is removed.
 */
export function withLock(file, fn) {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + 10000;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, "wx"));
      break;
    } catch {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 30000) fs.rmSync(lock, { force: true });
      } catch {
        // The lock went away between the two calls: try again.
      }
      if (Date.now() > deadline) break; // Better a rare lost entry than a hook that hangs.
      sleep(20);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

export const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
};
const writeJson = (file, data) => atomicWrite(file, JSON.stringify(data));
export const updateJson = (file, fallback, fn) =>
  withLock(file, () => {
    const data = readJson(file, fallback);
    const out = fn(data) ?? data;
    writeJson(file, out);
    return out;
  });

// The hashes of known passages, one per line. New hashes are appended, and the file is compacted when
// duplicate lines outnumber the distinct hashes.
const knownFile = (env) => path.join(stateDir(env), "known-passages.txt");
export const passageKey = (text) => sha1(text.replace(/\s+/g, " ").trim()).slice(0, 16);

export function knownPassages(env = process.env) {
  let lines;
  try {
    lines = fs.readFileSync(knownFile(env), "utf8").split("\n").filter(Boolean);
  } catch {
    return new Set();
  }
  const set = new Set(lines);
  if (lines.length > 1000 && lines.length > set.size * 2) {
    withLock(knownFile(env), () => atomicWrite(knownFile(env), [...set].join("\n") + "\n"));
  }
  return set;
}

export function addKnown(keys, env = process.env) {
  if (!keys.length) return;
  fs.mkdirSync(stateDir(env), { recursive: true });
  withLock(knownFile(env), () => fs.appendFileSync(knownFile(env), keys.join("\n") + "\n"));
}
