// Persistent single-use markers. Plan "Replay markers".
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureDir, fsyncDir } from "./state.mjs";

const replayDir = (dir) => {
  const d = path.join(dir, "replay");
  ensureDir(d);
  return d;
};

// Synchronous on purpose: callers rely on no await between check and use.
// Returns false when the marker already exists. keepUntil: epoch seconds.
export function consume(dir, cls, signer, id, keepUntil) {
  const d = replayDir(dir);
  const name = crypto.createHash("sha256").update(`${cls}:${signer}:${id}`).digest("hex");
  let fd;
  try {
    fd = fs.openSync(path.join(d, name), "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
  try {
    fs.writeSync(fd, String(keepUntil));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fsyncDir(d); // NutType: shared helper, no-op on Windows
  return true;
}

// Deletes markers with now > keepUntil (now: epoch seconds). Returns count removed.
// ponytail: unreadable or corrupt markers stay forever (fail closed); add a repair pass if they ever pile up.
export function prune(dir, now) {
  const d = replayDir(dir);
  let removed = 0;
  for (const name of fs.readdirSync(d)) {
    if (!/^[0-9a-f]{64}$/.test(name)) continue;
    const file = path.join(d, name);
    let content;
    try {
      content = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (/^\d{1,15}$/.test(content) && now > Number(content)) {
      fs.rmSync(file, { force: true });
      removed += 1;
    }
  }
  return removed;
}
