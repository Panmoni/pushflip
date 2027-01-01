import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkFileHash, checkTranscript, parseContributions } from "./ceremony.mjs";

const BEACON = "ab".repeat(32);

function chain() {
  return [
    { index: 1, name: "Ana", hash: "a1" },
    { index: 2, name: "Ben", hash: "b2" },
    { index: 3, name: "final beacon", hash: "c3", beacon: BEACON, iterationsExp: 10 },
  ];
}

function transcript() {
  return {
    contributions: [
      { name: "Ana", hash: "a1" },
      { name: "Ben", hash: "b2" },
    ],
    beacon: { value: BEACON, iterationsExp: 10 },
  };
}

test("checkFileHash accepts the right file and rejects a changed one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ceremony-"));
  const path = join(dir, "phase1");
  writeFileSync(path, "original");
  const expected = createHash("sha256").update("original").digest("hex");
  await checkFileHash(path, expected, "Phase 1 file");
  writeFileSync(path, "originaL");
  await assert.rejects(checkFileHash(path, expected, "Phase 1 file"), /wrong hash/);
  rmSync(dir, { recursive: true });
});

test("parseContributions reads snarkjs log messages, oldest first", () => {
  const messages = [
    "Circuit Hash: \n\t\t00000000",
    "-------------------------",
    "contribution #2 final beacon:\n\t\tcccc dddd\n\t\t3333 4444",
    `Beacon generator: ${BEACON}`,
    "Beacon iterations Exp: 10",
    "-------------------------",
    "contribution #1 Ana:\n\t\taaaa bbbb\n\t\t1111 2222",
  ];
  assert.deepEqual(parseContributions(messages), [
    { index: 1, name: "Ana", hash: "aaaabbbb11112222" },
    { index: 2, name: "final beacon", hash: "ccccdddd33334444", beacon: BEACON, iterationsExp: 10 },
  ]);
});

test("checkTranscript accepts a matching finished ceremony", () => {
  checkTranscript(transcript(), chain());
});

test("checkTranscript rejects a changed name, hash or beacon", () => {
  for (const change of [
    (t) => (t.contributions[0].name = "Eve"),
    (t) => (t.contributions[1].hash = "ff"),
    (t) => (t.beacon.value = "cd".repeat(32)),
    (t) => (t.beacon.iterationsExp = 11),
    (t) => t.contributions.pop(),
  ]) {
    const changed = transcript();
    change(changed);
    assert.throws(() => checkTranscript(changed, chain()));
  }
});

test("checkTranscript rejects a contribution made from a public value", () => {
  const found = chain();
  found[1].beacon = BEACON;
  assert.throws(() => checkTranscript(transcript(), found), /public value/);
});

test("checkTranscript rejects a ceremony with only a beacon", () => {
  const empty = { ...transcript(), contributions: [] };
  const found = [{ ...chain()[2], index: 1 }];
  assert.throws(() => checkTranscript(empty, found), /no contributions/);
});

test("checkTranscript accepts an unfinished ceremony only with partial", () => {
  const open = { ...transcript(), beacon: { value: null, iterationsExp: 10 } };
  const found = chain().slice(0, 2);
  assert.throws(() => checkTranscript(open, found), /not finished/);
  checkTranscript(open, found, { partial: true });
});
