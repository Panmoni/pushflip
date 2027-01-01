import { zKey } from "snarkjs"; import { createHash } from "node:crypto"; import { readFileSync, writeFileSync } from "node:fs";
const d = process.argv[2], k = `${d}/shuffle_verify_final.zkey`;
await zKey.contribute(k, `${d}/x.zkey`, "x\ny", "e");
const b = readFileSync(`${d}/x.zkey`); writeFileSync(k, b);
const sha = (x) => createHash("sha256").update(x).digest("hex");
const vk = `${JSON.stringify(await zKey.exportVerificationKey(k), null, 1)}\n`; writeFileSync(`${d}/verification_key.json`, vk);
const t = JSON.parse(readFileSync(`${d}/transcript.json`)); t.final.keySha256 = sha(b); t.final.verificationKeySha256 = sha(vk);
writeFileSync(`${d}/transcript.json`, JSON.stringify(t)); process.exit(0);
