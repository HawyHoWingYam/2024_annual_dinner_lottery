"use strict";

const fs = require("node:fs");
const path = require("node:path");

const FORMAT = "lottery-event-v1";
const MANIFEST = "manifest.json";
const CHECKSUM = "manifest.sha256";
const RESTORED = "restore-complete.json";
const SYNTHETIC = ".synthetic-testing";
const stat = (folder, name) => fs.lstatSync(path.join(folder, name), { throwIfNoEntry: false });
const same = (a, b) => path.relative(a, b) === "";

function reject(code, reason) {
  throw Object.assign(new Error(code), { code, reason });
}

// Also check outside the requested backup scope. A data-only copy otherwise
// drops both the rehearsal root marker and the one inside its audio cache.
function rejectRehearsal({ data, cache }) {
  const dirs = [data, cache, path.dirname(data), path.dirname(cache)];
  if (dirs.some(dir => stat(dir, "synthetic.only")) || stat(data, SYNTHETIC) || stat(cache, SYNTHETIC) ||
      stat(path.join(data, "audio_cache"), SYNTHETIC)) {
    reject("REHEARSAL_SOURCE", "Rehearsal files are not event data. Use --rehearsal with a dedicated folder");
  }
}

function readReceipt(root) {
  const file = stat(root, RESTORED);
  if (!file?.isFile() || file.nlink !== 1 || !file.size || file.size > 65536) return null;
  let receipt;
  try { receipt = JSON.parse(fs.readFileSync(path.join(root, RESTORED), "utf8")); }
  catch { return null; }
  if (receipt?.ok !== true || receipt.format !== FORMAT || typeof receipt.event?.initial !== "boolean" ||
      typeof receipt.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(receipt.sha256) ||
      typeof receipt.snapshot !== "string" || !/^[a-f0-9-]{36}$/.test(receipt.snapshot)) return null;
  return receipt;
}

// Paths are canonical local directories (an ordinary new cache may not yet
// exist). A receipt describes the original snapshot, not subsequent draws.
function checkEventPaths({ data, cache }) {
  rejectRehearsal({ data, cache });
  for (const root of new Set([data, cache, path.dirname(data), path.dirname(cache)])) {
    if (stat(root, CHECKSUM) || (stat(root, MANIFEST) && stat(root, "data") && stat(root, "cache"))) {
      reject("BACKUP_SOURCE", "Do not use the backup itself. Run eventBackup.cjs verify and restore to a new folder");
    }
    if (!stat(root, RESTORED)) continue;
    if (!same(data, path.join(root, "data")) || !same(cache, path.join(root, "cache"))) {
      reject("RESTORE_PAIR_REQUIRED", "Use the data and cache folders from the same completed restore");
    }
    const receipt = readReceipt(root);
    if (!receipt || !stat(root, "cache")?.isDirectory() ||
        (!receipt.event.initial && !stat(cache, require("../help").STATE_FILENAME)?.isFile())) {
      reject("INCOMPLETE_RESTORE", "Incomplete event restore. Verify the original backup and restore to a new folder");
    }
  }
}

module.exports = { FORMAT, MANIFEST, CHECKSUM, RESTORED, SYNTHETIC, rejectRehearsal, checkEventPaths };
