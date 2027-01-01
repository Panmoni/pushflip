#!/usr/bin/env node
/**
 * Phase 2 ceremony for the shuffle_verify circuit.
 *
 *   phase1                          download the published phase 1 file, check its hash
 *   start --beacon-source "<text>"  make the first key and the transcript
 *   contribute --name "<name>"      add one contribution
 *   finalize --beacon <64 hex>      apply the public random value, write the final keys
 *   verify [--partial]              check everything; --partial accepts an unfinished ceremony
 *
 * Every command but phase1 takes --dir (default: build/ceremony).
 * Instructions: docs/wiki/operations/phase-2-ceremony.md
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const BUILD_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../build");
const CIRCUIT = "shuffle_verify";
const R1CS = join(BUILD_DIR, `${CIRCUIT}.r1cs`);

// Perpetual Powers of Tau, 2^19, after contribution 80 and its public beacon,
// already prepared for phase 2. The project publishes no hash for this file, so
// this one was computed from a copy that passed `snarkjs powersoftau verify`.
const PHASE1 = {
  file: "ppot_0080_19.ptau",
  url: "https://pse-trusted-setup-ppot.s3.eu-central-1.amazonaws.com/pot28_0080/ppot_0080_19.ptau",
  sha256: "d0cadfb7d5bad6c5e0b012fb1c4bbaa3cc98fe249988f9f99d1818175e4c2015",
};
const PHASE1_PATH = join(BUILD_DIR, PHASE1.file);

const BEACON_NAME = "final beacon";
const BEACON_ITERATIONS_EXP = 10;
// Names go into the key file and the transcript, so keep them to one plain line.
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._@-]{0,63}$/;
const BEACON_PATTERN = /^[0-9a-f]{64}$/;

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

/**
 * snarkjs reports the contributions it found in a key only through its logger.
 * Anything unexpected here makes checkTranscript fail, never pass.
 */
export function parseContributions(messages) {
  const found = [];
  for (const message of messages) {
    const contribution = message.match(/^contribution #(\d+) (.*):\n([\s0-9a-f]+)$/);
    const generator = message.match(/^Beacon generator: ([0-9a-f]+)$/);
    const iterations = message.match(/^Beacon iterations Exp: (\d+)$/);
    if (contribution) {
      found.push({
        index: Number(contribution[1]),
        name: contribution[2],
        hash: contribution[3].replace(/\s/g, ""),
      });
    } else if (generator && found.length > 0) {
      found.at(-1).beacon = generator[1];
    } else if (iterations && found.length > 0) {
      found.at(-1).iterationsExp = Number(iterations[1]);
    }
  }
  // snarkjs lists the newest first.
  return found.reverse();
}

/** Compare the transcript with the contributions snarkjs found in the key. */
export function checkTranscript(transcript, found, { partial = false } = {}) {
  const listed = transcript.contributions;
  const { value } = transcript.beacon;
  const final = value !== null;

  if (!(final || partial)) {
    throw new Error("The ceremony is not finished: no final beacon yet (--partial checks it so far)");
  }
  // With no secret contribution, the final key comes from public values alone
  // and anyone could forge a proof.
  if (listed.length === 0) {
    throw new Error("The ceremony has no contributions");
  }
  const expectedCount = listed.length + (final ? 1 : 0);
  if (found.length !== expectedCount) {
    throw new Error(`The key has ${found.length} contributions, the transcript has ${expectedCount}`);
  }
  for (const [i, entry] of listed.entries()) {
    const actual = found[i];
    if (actual.index !== i + 1 || actual.name !== entry.name || actual.hash !== entry.hash) {
      throw new Error(`Contribution ${i + 1} (${entry.name}) does not match the key`);
    }
    if (actual.beacon !== undefined) {
      throw new Error(`Contribution ${i + 1} (${entry.name}) used a public value, not a secret`);
    }
  }
  if (final) {
    const last = found.at(-1);
    if (last.beacon !== value || last.iterationsExp !== transcript.beacon.iterationsExp) {
      throw new Error("The final beacon does not match the key");
    }
  }
}

function transcriptPath(dir) {
  return join(dir, "transcript.json");
}

function readTranscript(dir) {
  return JSON.parse(readFileSync(transcriptPath(dir), "utf-8"));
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
  if (!beaconSource) {
    throw new Error('start needs --beacon-source, for example "drand quicknet round 12345678"');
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

  // The system's random bytes are enough on their own; typed text only adds to them.
  let entropy = randomBytes(64).toString("hex");
  if (process.stdin.isTTY) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    entropy += await prompt.question("Type some random text, then press Enter (optional): ");
    prompt.close();
  }

  const { zKey } = await loadSnarkjs();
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

async function finalize(dir, beacon) {
  const value = (beacon ?? "").toLowerCase().replace(/^0x/, "");
  if (!BEACON_PATTERN.test(value)) {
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
  if (transcript.phase1.sha256 !== PHASE1.sha256) {
    throw new Error("The transcript names a different phase 1 file");
  }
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
  const found = parseContributions(messages);
  checkTranscript(transcript, found, { partial });

  if (isFinal) {
    if (found.at(-1).hash !== transcript.final.hash) {
      throw new Error("The final beacon hash does not match the key");
    }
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
    finalize: () => finalize(dir, values.beacon),
    verify: () => verify(dir, { partial: values.partial }),
  };
  const command = Object.hasOwn(commands, positionals[0] ?? "") && commands[positionals[0]];
  if (!command || positionals.length !== 1) {
    throw new Error(`Usage: ceremony.mjs <${Object.keys(commands).join(" | ")}> [options]`);
  }
  await command();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // snarkjs leaves worker threads running, so exit explicitly.
  main().then(
    () => process.exit(0),
    (error) => {
      console.error(`FAILED: ${error.message}`);
      process.exit(1);
    }
  );
}
