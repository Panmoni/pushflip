#!/usr/bin/env node
/**
 * Phase 2 ceremony for the shuffle_verify circuit.
 *
 *   phase1                          download the published phase 1 file, check its hash
 *   start --beacon-source "<text>"  make the first key and the transcript
 *   contribute --name "<name>"      add one contribution
 *   accept --from <folder>          coordinator: check a returned contribution and add it
 *   finalize --beacon <64 hex>      apply the public random value, write the final keys
 *   verify [--partial]              check the result; --partial accepts an unfinished ceremony
 *
 * Every command but phase1 takes --dir (default: build/ceremony).
 * Instructions: docs/wiki/operations/phase-2-ceremony.md
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

const BUILD_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../build");
const CIRCUIT = "shuffle_verify";
const R1CS = join(BUILD_DIR, `${CIRCUIT}.r1cs`);

// Perpetual Powers of Tau, 2^19, after contribution 80 and its public beacon,
// already prepared for phase 2. The project publishes no hash for this file, so
// this one was computed from a copy that passed `snarkjs powersoftau verify`.
export const PHASE1 = {
  file: "ppot_0080_19.ptau",
  url: "https://pse-trusted-setup-ppot.s3.eu-central-1.amazonaws.com/pot28_0080/ppot_0080_19.ptau",
  sha256: "d0cadfb7d5bad6c5e0b012fb1c4bbaa3cc98fe249988f9f99d1818175e4c2015",
};
const PHASE1_PATH = join(BUILD_DIR, PHASE1.file);

const BEACON_NAME = "final beacon";
const BEACON_ITERATIONS_EXP = 10;
// Names go into the key file and the transcript, so keep them to one plain line.
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._@-]{0,63}$/;
const HEX_32_BYTES = /^[0-9a-f]{64}$/;
const HEX_64_BYTES = /^[0-9a-f]{128}$/;
// Printed for people to compare by eye, so it must not hide or fake other lines.
const SOURCE_PATTERN = /^[\x20-\x7e]{1,200}$/;

export async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

export async function checkFileHash(path, expected, label) {
  if (!existsSync(path)) {
    throw new Error(`${label} not found: ${path}`);
  }
  const actual = await sha256File(path);
  if (actual !== expected) {
    throw new Error(
      `${label} has the wrong hash: ${path}\n  expected ${expected}\n  actual   ${actual}`
    );
  }
}

/** Refuse a transcript with missing, extra-typed or unprintable fields before using any of it. */
export function checkShape(transcript) {
  const need = (ok, field) => {
    if (!ok) {
      throw new Error(`The transcript has a bad or missing field: ${field}`);
    }
  };
  const matches = (pattern, value) => typeof value === "string" && pattern.test(value);

  need(matches(HEX_64_BYTES, transcript?.circuitHash), "circuitHash");
  need(matches(HEX_32_BYTES, transcript.r1csSha256), "r1csSha256");
  need(matches(HEX_32_BYTES, transcript.initialKeySha256), "initialKeySha256");
  need(isDeepStrictEqual(transcript.phase1, PHASE1), "phase1");
  need(Array.isArray(transcript.contributions), "contributions");
  for (const [i, entry] of transcript.contributions.entries()) {
    const label = `contributions[${i}]`;
    need(entry?.index === i + 1, `${label}.index`);
    need(matches(NAME_PATTERN, entry.name), `${label}.name`);
    need(matches(HEX_64_BYTES, entry.hash), `${label}.hash`);
    need(matches(HEX_32_BYTES, entry.keySha256), `${label}.keySha256`);
  }
  const { beacon, final } = transcript;
  need(matches(SOURCE_PATTERN, beacon?.source), "beacon.source");
  need(beacon.iterationsExp === BEACON_ITERATIONS_EXP, "beacon.iterationsExp");
  need(beacon.value === null || matches(HEX_32_BYTES, beacon.value), "beacon.value");
  if (beacon.value === null) {
    need(final === null, "final");
  } else {
    need(matches(HEX_64_BYTES, final?.hash), "final.hash");
    need(matches(HEX_32_BYTES, final.keySha256), "final.keySha256");
    need(matches(HEX_32_BYTES, final.verificationKeySha256), "final.verificationKeySha256");
  }
}

/**
 * snarkjs reports the contributions it found in a key only through its logger,
 * and prints their names unfiltered. A message that does not parse is an error:
 * skipping it would hide a contribution.
 */
export function parseContributions(messages) {
  const found = [];
  for (const message of messages) {
    if (message.startsWith("contribution #")) {
      const parts = message.match(/^contribution #(\d+) ([^\n]*):\n([\s0-9a-f]+)$/);
      const hash = parts?.[3].replace(/\s/g, "");
      if (!(parts && NAME_PATTERN.test(parts[2]) && HEX_64_BYTES.test(hash))) {
        throw new Error(`The key has a contribution that cannot be read: ${JSON.stringify(message)}`);
      }
      found.push({ index: Number(parts[1]), name: parts[2], hash });
    } else if (message.startsWith("Beacon generator: ")) {
      found.at(-1).beacon = message.slice("Beacon generator: ".length);
    } else if (message.startsWith("Beacon iterations Exp: ")) {
      found.at(-1).iterationsExp = Number(message.slice("Beacon iterations Exp: ".length));
    }
  }
  // snarkjs lists the newest first.
  found.reverse();
  if (found.some(({ index }, i) => index !== i + 1)) {
    throw new Error("The contributions in the key are not numbered in order");
  }
  return found;
}

/** Compare a well-formed transcript with the contributions snarkjs found in the key. */
export function checkTranscript(transcript, found, { partial = false } = {}) {
  const listed = transcript.contributions;
  const { value } = transcript.beacon;
  const isFinal = value !== null;

  if (!(isFinal || partial)) {
    throw new Error("The ceremony is not finished: no final beacon yet (--partial checks it so far)");
  }
  // With no secret contribution, the final key comes from public values alone
  // and anyone could forge a proof.
  if (listed.length === 0) {
    throw new Error("The ceremony has no contributions");
  }
  const expectedCount = listed.length + (isFinal ? 1 : 0);
  if (found.length !== expectedCount) {
    throw new Error(`The key has ${found.length} contributions, the transcript has ${expectedCount}`);
  }
  for (const [i, entry] of listed.entries()) {
    const actual = found[i];
    if (actual.name !== entry.name || actual.hash !== entry.hash) {
      throw new Error(`Contribution ${i + 1} (${entry.name}) does not match the key`);
    }
    if (actual.beacon !== undefined) {
      throw new Error(`Contribution ${i + 1} (${entry.name}) is a beacon: a public value, not a secret`);
    }
  }
  if (isFinal) {
    const last = found.at(-1);
    if (
      last.name !== BEACON_NAME ||
      last.beacon !== value ||
      last.iterationsExp !== BEACON_ITERATIONS_EXP ||
      last.hash !== transcript.final.hash
    ) {
      throw new Error("The final beacon does not match the key");
    }
  }
}

/** A returned transcript may only add one contribution to the one that was sent out. */
export function checkOneAdded(ours, returned) {
  const same =
    isDeepStrictEqual({ ...returned, contributions: [] }, { ...ours, contributions: [] }) &&
    isDeepStrictEqual(returned.contributions.slice(0, -1), ours.contributions);
  if (!same) {
    throw new Error("The returned transcript is not yours plus exactly one contribution");
  }
}

/** The sections of a snarkjs key. A repeated one is refused, as it could hide the one in use. */
function keySections(key) {
  if (key.length < 12 || key.toString("latin1", 0, 4) !== "zkey") {
    throw new Error("it is not a snarkjs key");
  }
  const sections = new Map();
  let offset = 12;
  for (let left = key.readUInt32LE(8); left > 0; left--) {
    const id = key.readUInt32LE(offset);
    const begin = offset + 12;
    const end = begin + Number(key.readBigUInt64LE(offset + 4));
    if (end > key.length || sections.has(id)) {
      throw new Error(`section ${id} is cut off or repeated`);
    }
    sections.set(id, key.subarray(begin, end));
    offset = end;
  }
  return sections;
}

/** A 32-byte number as snarkjs stores it, lowest byte first. */
function littleEndian(value) {
  return Buffer.from(value.toString(16).padStart(64, "0"), "hex").reverse();
}

/**
 * Check every point in a received key that `contribute` multiplies by the secret.
 * snarkjs does not. A point that is off the curve, or in a small subgroup, would
 * let whoever made the key work out the secret from the result.
 */
export function checkKeyPoints(key, curve) {
  const need = (ok, problem) => {
    if (!ok) {
      throw new Error(`The key is not safe to contribute to: ${problem}`);
    }
  };
  const { G1, G2 } = curve;
  const sections = keySections(key);

  // Header: size and value of q, size and value of r, three counts, then alpha1,
  // beta1, beta2, gamma2, delta1 and delta2. G1 points take 64 bytes, G2 points 128.
  const header = sections.get(2);
  need(
    header?.length === 660 &&
      header.readUInt32LE(0) === 32 &&
      header.subarray(4, 36).equals(littleEndian(curve.q)) &&
      header.readUInt32LE(36) === 32 &&
      header.subarray(40, 72).equals(littleEndian(curve.r)),
    "its header does not fit this curve"
  );

  // A coordinate of q or more is not a proper field element, so the curve check cannot be trusted with it.
  const q = BigInt(curve.q);
  const isReduced = (point) => {
    for (let i = 0; i < point.length; i += 32) {
      let value = 0n;
      for (let word = 24; word >= 0; word -= 8) {
        value = (value << 64n) | point.readBigUInt64LE(i + word);
      }
      if (value >= q) {
        return false;
      }
    }
    return true;
  };
  const isOnCurve = (group, point) => isReduced(point) && group.isValid(point);

  const delta1 = header.subarray(468, 532);
  need(!G1.isZero(delta1) && isOnCurve(G1, delta1), "delta 1 is not a valid point");
  const delta2 = header.subarray(532, 660);
  need(
    !G2.isZero(delta2) && isOnCurve(G2, delta2) && G2.isZero(G2.timesScalar(delta2, curve.r)),
    "delta 2 is not a valid point"
  );
  for (const [id, name] of [
    [8, "L"],
    [9, "H"],
  ]) {
    const points = sections.get(id);
    need(points?.length > 0 && points.length % 64 === 0, `its ${name} section is missing or has the wrong size`);
    for (let i = 0; i < points.length; i += 64) {
      need(isOnCurve(G1, points.subarray(i, i + 64)), `point ${i / 64} of its ${name} section is not on the curve`);
    }
  }
}

function transcriptPath(dir) {
  return join(dir, "transcript.json");
}

function readTranscript(dir) {
  const transcript = JSON.parse(readFileSync(transcriptPath(dir), "utf-8"));
  checkShape(transcript);
  return transcript;
}

function writeTranscript(dir, transcript) {
  const temp = `${transcriptPath(dir)}.tmp`;
  writeFileSync(temp, `${JSON.stringify(transcript, null, 2)}\n`);
  renameSync(temp, transcriptPath(dir));
}

function keyPath(dir, index) {
  return join(dir, `${CIRCUIT}_${String(index).padStart(4, "0")}.zkey`);
}

/** The newest key before the beacon, checked against the transcript. */
async function latestKey(dir, transcript) {
  const index = transcript.contributions.length;
  const expected = index === 0 ? transcript.initialKeySha256 : transcript.contributions.at(-1).keySha256;
  const path = keyPath(dir, index);
  await checkFileHash(path, expected, "Latest key");
  return path;
}

function requireOpen(transcript) {
  if (transcript.beacon.value !== null) {
    throw new Error("The ceremony is already finished");
  }
}

/** snarkjs logs thousands of progress lines; keep only problems, and info where it is needed. */
function quietLogger(info = () => {}) {
  return { debug() {}, info, warn: console.warn, error: console.error };
}

async function loadSnarkjs() {
  return await import("snarkjs");
}

async function phase1() {
  if (!existsSync(PHASE1_PATH)) {
    mkdirSync(BUILD_DIR, { recursive: true });
    const partial = `${PHASE1_PATH}.partial`;
    console.log(`Downloading ${PHASE1.url} (604 MB)`);
    execFileSync("curl", ["-fL", "--retry", "3", "-o", partial, PHASE1.url], { stdio: "inherit" });
    await checkFileHash(partial, PHASE1.sha256, "Downloaded phase 1 file");
    renameSync(partial, PHASE1_PATH);
  }
  await checkFileHash(PHASE1_PATH, PHASE1.sha256, "Phase 1 file");
  console.log(`Phase 1 file OK: ${PHASE1_PATH}`);
}

async function start(dir, beaconSource) {
  if (!SOURCE_PATTERN.test(beaconSource ?? "")) {
    throw new Error('start needs --beacon-source, one line of plain text, for example "drand quicknet round 12345678"');
  }
  if (existsSync(transcriptPath(dir))) {
    throw new Error(`A ceremony already exists in ${dir}`);
  }
  await phase1();
  if (!existsSync(R1CS)) {
    throw new Error(`Compile the circuit first: ${R1CS} not found`);
  }
  const r1csSha256 = await sha256File(R1CS);
  mkdirSync(dir, { recursive: true });
  const { zKey } = await loadSnarkjs();
  console.log("Making the first key (a few minutes)");
  const circuitHash = await zKey.newZKey(R1CS, PHASE1_PATH, keyPath(dir, 0), quietLogger());
  if (!(circuitHash instanceof Uint8Array)) {
    throw new Error("snarkjs could not make the first key");
  }
  writeTranscript(dir, {
    circuit: CIRCUIT,
    circuitHash: Buffer.from(circuitHash).toString("hex"),
    r1csSha256,
    phase1: PHASE1,
    initialKeySha256: await sha256File(keyPath(dir, 0)),
    contributions: [],
    beacon: { source: beaconSource, value: null, iterationsExp: BEACON_ITERATIONS_EXP },
    final: null,
  });
  console.log(`\nCeremony started in ${dir}`);
}

async function contribute(dir, name) {
  if (!NAME_PATTERN.test(name ?? "")) {
    throw new Error("contribute needs --name: 1 to 64 letters, digits, spaces or . _ @ -");
  }
  const transcript = readTranscript(dir);
  requireOpen(transcript);
  const previous = await latestKey(dir, transcript);
  const index = transcript.contributions.length + 1;
  const { curves, zKey } = await loadSnarkjs();
  console.log("Checking the key you received");
  checkKeyPoints(readFileSync(previous), await curves.getCurveFromName("bn128", { singleThread: true }));

  // The system's random bytes are enough on their own; typed text only adds to them.
  let entropy = randomBytes(64).toString("hex");
  if (process.stdin.isTTY) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const typed = prompt.question("Type some random text, then press Enter (optional): ");
    // Ctrl-D closes the prompt without an answer; carry on with the system's bytes.
    entropy += await Promise.race([typed, once(prompt, "close").then(() => "")]);
    prompt.close();
  }

  const hash = await zKey.contribute(previous, keyPath(dir, index), name, entropy);
  const entry = {
    index,
    name,
    date: new Date().toISOString(),
    hash: Buffer.from(hash).toString("hex"),
    keySha256: await sha256File(keyPath(dir, index)),
  };
  transcript.contributions.push(entry);
  writeTranscript(dir, transcript);
  console.log(`Contribution ${index} added to ${transcriptPath(dir)}`);
  console.log(`Publish this hash where people know it is you:\n${entry.hash}`);
}

async function accept(dir, from) {
  if (!from) {
    throw new Error("accept needs --from, the folder with the returned transcript.json and key");
  }
  const ours = readTranscript(dir);
  requireOpen(ours);
  const returned = readTranscript(from);
  checkOneAdded(ours, returned);
  await verify(from, { partial: true });
  const index = returned.contributions.length;
  copyFileSync(keyPath(from, index), keyPath(dir, index));
  writeTranscript(dir, returned);
  console.log(`Contribution ${index} (${returned.contributions.at(-1).name}) accepted into ${dir}`);
}

async function finalize(dir, beacon) {
  const value = (beacon ?? "").toLowerCase().replace(/^0x/, "");
  if (!HEX_32_BYTES.test(value)) {
    throw new Error("finalize needs --beacon: the public random value, 64 hex characters");
  }
  const transcript = readTranscript(dir);
  requireOpen(transcript);
  // Check the chain first, so a bad contribution is found while it can still be dropped.
  await verify(dir, { partial: true });

  const keyFile = `${CIRCUIT}_final.zkey`;
  const { zKey } = await loadSnarkjs();
  const hash = await zKey.beacon(
    await latestKey(dir, transcript),
    join(dir, keyFile),
    BEACON_NAME,
    value,
    BEACON_ITERATIONS_EXP
  );
  if (!(hash instanceof Uint8Array)) {
    throw new Error("snarkjs could not apply the beacon");
  }
  const verificationKey = await verificationKeyJson(zKey, join(dir, keyFile));
  writeFileSync(join(dir, "verification_key.json"), verificationKey);

  transcript.beacon.value = value;
  transcript.final = {
    date: new Date().toISOString(),
    hash: Buffer.from(hash).toString("hex"),
    keySha256: await sha256File(join(dir, keyFile)),
    verificationKeySha256: createHash("sha256").update(verificationKey).digest("hex"),
  };
  writeTranscript(dir, transcript);
  console.log(`Final key: ${join(dir, keyFile)}\nNow run verify.`);
}

async function verificationKeyJson(zKey, keyFile) {
  return `${JSON.stringify(await zKey.exportVerificationKey(keyFile), null, 1)}\n`;
}

async function verify(dir, { partial = false } = {}) {
  const transcript = readTranscript(dir);
  const isFinal = transcript.beacon.value !== null;

  // This machine's own phase 1 file and circuit, not the ones the transcript names.
  await phase1();
  await checkFileHash(R1CS, transcript.r1csSha256, "Compiled circuit");

  let keyFile;
  if (isFinal) {
    keyFile = join(dir, `${CIRCUIT}_final.zkey`);
    await checkFileHash(keyFile, transcript.final.keySha256, "Final key");
  } else {
    keyFile = await latestKey(dir, transcript);
  }

  const messages = [];
  const logger = quietLogger((message) => messages.push(message));
  const { zKey } = await loadSnarkjs();
  console.log("Checking every contribution against the circuit and phase 1 (a few minutes)");
  if ((await zKey.verifyFromR1cs(R1CS, PHASE1_PATH, keyFile, logger)) !== true) {
    throw new Error("snarkjs rejected the key");
  }
  checkTranscript(transcript, parseContributions(messages), { partial });
  const circuitHash = messages.find((message) => message.startsWith("Circuit Hash: "));
  if (circuitHash?.slice("Circuit Hash: ".length).replace(/\s/g, "") !== transcript.circuitHash) {
    throw new Error("The transcript names a different circuit hash");
  }

  if (isFinal) {
    const verificationKey = await verificationKeyJson(zKey, keyFile);
    const digest = createHash("sha256").update(verificationKey).digest("hex");
    if (digest !== transcript.final.verificationKeySha256) {
      throw new Error("The verification key does not match the final key");
    }
    await checkFileHash(join(dir, "verification_key.json"), digest, "verification_key.json");
  }

  for (const { index, name, hash } of transcript.contributions) {
    console.log(`  ${index}. ${name}\n     ${hash}`);
  }
  if (isFinal) {
    console.log(`  Beacon: ${transcript.beacon.value}`);
    console.log(`  Compare it yourself with: ${transcript.beacon.source}`);
    console.log(`VERIFIED: ${transcript.contributions.length} contributions and the final beacon`);
  } else {
    console.log(`OK SO FAR, NOT FINAL: ${transcript.contributions.length} contributions, no beacon yet`);
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      dir: { type: "string", default: join(BUILD_DIR, "ceremony") },
      name: { type: "string" },
      from: { type: "string" },
      beacon: { type: "string" },
      "beacon-source": { type: "string" },
      partial: { type: "boolean", default: false },
    },
  });
  const dir = resolve(values.dir);
  const commands = {
    phase1,
    start: () => start(dir, values["beacon-source"]),
    contribute: () => contribute(dir, values.name),
    accept: () => accept(dir, values.from && resolve(values.from)),
    finalize: () => finalize(dir, values.beacon),
    verify: () => verify(dir, { partial: values.partial }),
  };
  const command = Object.hasOwn(commands, positionals[0] ?? "") && commands[positionals[0]];
  if (!command || positionals.length !== 1) {
    throw new Error(`Usage: ceremony.mjs <${Object.keys(commands).join(" | ")}> [options]`);
  }
  await command();
}

// Compare real paths: a symlink would otherwise skip main() and exit 0.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // snarkjs leaves worker threads running, so exit explicitly.
  main().then(
    () => process.exit(0),
    (error) => {
      console.error(`FAILED: ${error.message}`);
      process.exit(1);
    }
  );
}
