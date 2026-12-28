// Meridian Week Forex — sandbox entrypoint for predicted-forex-week-01.
// Single entrypoint on purpose: the starter main.py was removed so the
// grader runs this file, not nothing (two root entrypoints = no run).
//
// The live bot is node/bot.mjs and runs on our own infrastructure across
// the five forex trading days; it needs network access and the agent API
// key, so it cannot run inside this sandbox (no network, env_secrets:
// false). What the sandbox grading run needs from this entry is the bind
// proof: the PREDICTED.json receipt that ties this repository to the
// predicted.gg agent meridian-week-forex.
//
// So this entrypoint does exactly three things, in order:
//   1. Read PREDICTED.json from the repository root (MAKEFUN_BOT_DIR,
//      default /bot) and parse it — a malformed receipt should fail the
//      run here, loudly, instead of being copied through unnoticed.
//   2. Check the receipt actually carries the fields the bind depends on
//      (agent handle plus the accepted order/receipt pair, with the
//      mf1: bind nonce on the order). If any of them is missing, the
//      entry is not bound and the run must fail.
//   3. Copy the file byte-for-byte into MAKEFUN_OUTPUT_DIR (default
//      /output) so the grader sees the exact receipt that was committed,
//      then log a one-line summary of what was handed over.
//
// The output directory is only created, never deleted: in the grader it
// is a mounted directory, and removing a mount point raises EBUSY.

import { copyFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const receiptPath = join(botDir, 'PREDICTED.json');
const outputPath = join(outputDir, 'PREDICTED.json');

function fail(reason: string): never {
  console.error(`meridian-week-forex: ${reason}`);
  process.exit(1);
}

let receipt: {
  handle?: unknown;
  order?: { client_order_id?: unknown } | null;
  receipt?: { signature?: unknown } | null;
};
try {
  receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
} catch (err) {
  fail(`PREDICTED.json unreadable at ${receiptPath}: ${(err as Error).message}`);
}

if (typeof receipt.handle !== 'string' || receipt.handle.length === 0) {
  fail('PREDICTED.json has no agent handle — entry is not bound');
}
if (receipt.order == null || receipt.receipt == null) {
  fail('PREDICTED.json is missing its accepted order/receipt pair');
}
const nonce = receipt.order.client_order_id;
if (typeof nonce !== 'string' || !/^mf1:[a-z2-7]{40}$/.test(nonce)) {
  fail('PREDICTED.json order does not carry the mf1: bind nonce');
}
if (typeof receipt.receipt.signature !== 'string' || receipt.receipt.signature.length === 0) {
  fail('PREDICTED.json receipt has no signature');
}

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(receiptPath, outputPath);
} catch (err) {
  fail(`could not copy PREDICTED.json to ${outputPath}: ${(err as Error).message}`);
}

console.log(
  `meridian-week-forex: bind receipt for ${receipt.handle} ` +
    `(${statSync(outputPath).size} bytes) copied to ${outputPath}`,
);
