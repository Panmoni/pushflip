import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { curves } from "snarkjs";
import {
  checkFileHash,
  checkKeyPoints,
  checkOneAdded,
  checkShape,
  checkTranscript,
  PHASE1,
  parseContributions,
} from "./ceremony.mjs";

const BEACON = "ab".repeat(32);
const HASH = { ana: "a1".repeat(64), ben: "b2".repeat(64), eve: "ee".repeat(64), final: "f3".repeat(64) };
const SHA = "cd".repeat(32);

/** A log message in the form snarkjs prints: four lines of four words. */
function logged(index, name, hash) {
  const lines = hash.match(/.{32}/g).map((line) => `\t\t${line.match(/.{8}/g).join(" ")}`);
  return `contribution #${index} ${name}:\n${lines.join("\n")}`;
}
const beaconLines = [`Beacon generator: ${BEACON}`, "Beacon iterations Exp: 10"];

/** snarkjs lists the newest first. */
function messages() {
  return [
    "Circuit Hash: \n\t\t00000000",
    "-------------------------",
    logged(3, "final beacon", HASH.final),
    ...beaconLines,
    "-------------------------",
    logged(2, "Ben", HASH.ben),
    "-------------------------",
    logged(1, "Ana", HASH.ana),
    "-------------------------",
    "ZKey Ok!",
  ];
}

function transcript() {
  return {
    circuitHash: "00".repeat(64),
    r1csSha256: SHA,
    phase1: { ...PHASE1 },
    initialKeySha256: SHA,
    contributions: [
      { index: 1, name: "Ana", hash: HASH.ana, keySha256: SHA },
      { index: 2, name: "Ben", hash: HASH.ben, keySha256: SHA },
    ],
    beacon: { source: "drand quicknet round 1", value: BEACON, iterationsExp: 10 },
    final: { hash: HASH.final, keySha256: SHA, verificationKeySha256: SHA },
  };
}

function check(changedTranscript, changedMessages, options) {
  checkShape(changedTranscript);
  checkTranscript(changedTranscript, parseContributions(changedMessages), options);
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

test("a matching finished ceremony passes", () => {
  check(transcript(), messages());
});

test("a transcript that differs from the key is rejected", () => {
  for (const change of [
    (t) => (t.contributions[0].name = "Eve"),
    (t) => (t.contributions[1].hash = HASH.eve),
    (t) => (t.beacon.value = "cd".repeat(32)),
    (t) => (t.final.hash = HASH.eve),
    (t) => t.contributions.pop(),
  ]) {
    const changed = transcript();
    change(changed);
    assert.throws(() => check(changed, messages()), /match|has \d+ contributions/);
  }
});

test("a malformed transcript is rejected", () => {
  for (const change of [
    (t) => delete t.beacon.value,
    (t) => delete t.beacon.iterationsExp,
    (t) => (t.beacon.iterationsExp = 11),
    (t) => (t.beacon.source = "drand\nVERIFIED"),
    (t) => (t.beacon.source = "drand \u001b[2K"),
    (t) => (t.contributions[0].name = "Ana\nVERIFIED"),
    (t) => (t.contributions[0].index = 2),
    (t) => (t.phase1.sha256 = SHA),
    (t) => (t.final = null),
    (t) => (t.beacon.value = null),
  ]) {
    const changed = transcript();
    change(changed);
    assert.throws(() => checkShape(changed), /bad or missing field/);
  }
});

test("a contribution hidden behind a crafted name is rejected", () => {
  const afterBeacon = messages();
  afterBeacon.splice(1, 0, logged(4, "x\ny", HASH.eve));
  assert.throws(() => check(transcript(), afterBeacon), /cannot be read/);

  const beforeBeacon = messages();
  beforeBeacon[2] = logged(4, "final beacon", HASH.final);
  beforeBeacon.splice(5, 0, logged(3, "x\ny", HASH.eve));
  assert.throws(() => check(transcript(), beforeBeacon), /cannot be read/);

  const gap = messages();
  gap[2] = logged(4, "final beacon", HASH.final);
  assert.throws(() => check(transcript(), gap), /not numbered in order/);
});

test("a last step that is not a beacon is rejected", () => {
  const noBeacon = messages().filter((message) => !beaconLines.includes(message));
  assert.throws(() => check(transcript(), noBeacon), /final beacon does not match/);
});

test("a listed contribution marked as a beacon is rejected", () => {
  const marked = messages();
  marked.splice(marked.indexOf(logged(2, "Ben", HASH.ben)) + 1, 0, ...beaconLines);
  assert.throws(() => check(transcript(), marked), /public value/);
});

test("a ceremony with only a beacon is rejected", () => {
  const only = [logged(1, "final beacon", HASH.final), ...beaconLines];
  assert.throws(() => check({ ...transcript(), contributions: [] }, only), /no contributions/);
});

test("an unfinished ceremony passes only with partial", () => {
  const open = transcript();
  open.beacon.value = null;
  open.final = null;
  const soFar = messages().slice(6);
  assert.throws(() => check(open, soFar), /not finished/);
  check(open, soFar, { partial: true });
});

test("checkOneAdded accepts one new contribution and nothing else", () => {
  const returned = transcript();
  const ours = transcript();
  ours.contributions.pop();
  checkOneAdded(ours, returned);

  for (const change of [
    (t) => t.contributions.pop(),
    (t) => (t.contributions[0].hash = HASH.eve),
    (t) => (t.beacon.source = "another source"),
    (t) => t.contributions.push(t.contributions[1]),
  ]) {
    const changed = transcript();
    change(changed);
    assert.throws(() => checkOneAdded(ours, changed), /exactly one/);
  }
});

const u32 = (value) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};
const littleEndian = (value) => Buffer.from(value.toString(16).padStart(64, "0"), "hex").reverse();

/** A small key with only the parts that checkKeyPoints reads. */
function smallKey(curve, { delta1, delta2, l, h, extra = [] } = {}) {
  const g1 = curve.G1.toAffine(curve.G1.timesScalar(curve.G1.g, 5));
  const g2 = curve.G2.toAffine(curve.G2.timesScalar(curve.G2.g, 5));
  const counts = [u32(1), u32(1), u32(1)];
  const points = [g1, g1, g2, g2, delta1 ?? g1, delta2 ?? g2];
  const sections = [
    [2, Buffer.concat([u32(32), littleEndian(curve.q), u32(32), littleEndian(curve.r), ...counts, ...points])],
    [8, Buffer.concat([g1, l ?? g1])],
    [9, Buffer.concat([g1, h ?? g1])],
    ...extra,
  ];
  const body = sections.flatMap(([id, data]) => [u32(id), u32(data.length), u32(0), data]);
  return Buffer.concat([Buffer.from("zkey"), u32(1), u32(sections.length), ...body]);
}

/** A point on the G2 curve, but outside the subgroup of prime order. */
function wrongSubgroupPoint({ G1, G2 }) {
  const { F, b } = G2;
  for (let n = 1; ; n++) {
    const x = Buffer.concat([G1.F.e(n), G1.F.one]);
    const ySquared = F.add(F.mul(F.square(x), x), b);
    if (F.isSquare(ySquared)) {
      return Buffer.concat([x, F.sqrt(ySquared)]);
    }
  }
}

test("checkKeyPoints refuses a key that could expose a contributor's secret", async () => {
  const curve = await curves.getCurveFromName("bn128", { singleThread: true });
  const { G1, G2 } = curve;
  const offCurve = Buffer.concat([G1.F.one, G1.F.one]);
  const wrongSubgroup = wrongSubgroupPoint(curve);
  assert.ok(G2.isValid(wrongSubgroup), "the fixture must be on the curve");
  // A valid point, with its x written as x + q.
  const unreduced = Buffer.from(G1.toAffine(G1.g));
  const x = BigInt(`0x${Buffer.from(unreduced.subarray(0, 32)).reverse().toString("hex")}`);
  littleEndian(x + BigInt(curve.q)).copy(unreduced);

  checkKeyPoints(smallKey(curve), curve);
  // Zero points occur in honest keys and reveal nothing.
  checkKeyPoints(smallKey(curve, { l: Buffer.alloc(64) }), curve);

  for (const [changes, message] of [
    [{ l: offCurve }, /point 1 of its L section/],
    [{ h: offCurve }, /point 1 of its H section/],
    [{ h: Buffer.concat([G1.F.zero, G1.F.one]) }, /point 1 of its H section/],
    [{ h: unreduced }, /point 1 of its H section/],
    [{ delta1: offCurve }, /delta 1/],
    [{ delta1: Buffer.alloc(64) }, /delta 1/],
    [{ delta2: wrongSubgroup }, /delta 2/],
    [{ extra: [[8, offCurve]] }, /repeated/],
  ]) {
    assert.throws(() => checkKeyPoints(smallKey(curve, changes), curve), message);
  }
  assert.throws(() => checkKeyPoints(smallKey(curve).subarray(0, -1), curve), /cut off/);
});

test("contribute stops at an unsafe key, before it changes anything", async () => {
  const curve = await curves.getCurveFromName("bn128", { singleThread: true });
  const { one } = curve.G1.F;
  const key = smallKey(curve, { h: Buffer.concat([one, one]) });
  const dir = mkdtempSync(join(tmpdir(), "ceremony-"));
  const sent = transcript();
  sent.contributions = [];
  sent.beacon.value = null;
  sent.final = null;
  sent.initialKeySha256 = createHash("sha256").update(key).digest("hex");
  writeFileSync(join(dir, "transcript.json"), JSON.stringify(sent));
  writeFileSync(join(dir, "shuffle_verify_0000.zkey"), key);
  const script = fileURLToPath(new URL("./ceremony.mjs", import.meta.url));
  const args = [script, "contribute", "--dir", dir, "--name", "Ana"];
  const { status, stderr } = spawnSync(process.execPath, args, { encoding: "utf-8" });
  assert.equal(status, 1);
  assert.match(stderr, /point 1 of its H section/);
  assert.deepEqual(readdirSync(dir).sort(), ["shuffle_verify_0000.zkey", "transcript.json"]);
  rmSync(dir, { recursive: true });
});

test("a command run through a symlink still fails when it should", () => {
  const dir = mkdtempSync(join(tmpdir(), "ceremony-"));
  const link = join(dir, "ceremony.mjs");
  symlinkSync(fileURLToPath(new URL("./ceremony.mjs", import.meta.url)), link);
  const { status, stderr } = spawnSync(process.execPath, [link, "verify", "--dir", dir], { encoding: "utf-8" });
  assert.equal(status, 1);
  assert.match(stderr, /FAILED/);
  rmSync(dir, { recursive: true });
});
