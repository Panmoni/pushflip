---
title: Phase 2 Ceremony
diataxis_type: how-to
last_compiled: 2027-01-01
---

# Phase 2 Ceremony

The deck proof needs a proving key made from secret random numbers. Whoever knows all of those numbers can forge a proof for a stacked deck. A ceremony splits them between people: each contributor mixes in a secret and forgets it. **The key is safe if at least one contributor was honest and nobody has their secret.**

The live devnet key does not come from a ceremony. See [FAQ Q15](../reference/faq.md#q15).

| You want to | Read |
|---|---|
| Add a contribution | [Contribute](#contribute) |
| Check the result | [Verify](#verify) |
| Run the ceremony | [Coordinate](#coordinate) |

## Set up

You need Git, [Node.js](https://nodejs.org/) 22 or later, `curl`, and about 2 GB of free disk space.

```bash
git clone https://github.com/Panmoni/pushflip.git
cd pushflip
npx pnpm@10.28.0 install --frozen-lockfile
cd zk-circuits
mkdir -p build/ceremony
```

Keep the pnpm version as written: newer ones refuse this repo's lockfile.

Run every command on this page from `zk-circuits/`. The commands keep their files in `build/ceremony/`. Use `--dir <folder>` for another place.

## Contribute

1. Get two files from the coordinator: `transcript.json` and the newest numbered key, such as `shuffle_verify_0002.zkey`. Put both in `build/ceremony/`.
2. Add your contribution. Use the name you want in the public transcript:

    ```bash
    node scripts/ceremony.mjs contribute --name "Your Name"
    ```

    It first checks the key you received, and stops if a bad point in it could expose your secret. Then it asks for some random typing. That is optional: your computer's random numbers are always used too.

3. Send the coordinator the new `transcript.json` and the new key, whose number is one higher.
4. Publish the hash the command printed somewhere people know is yours, such as your social media account or a signed message. The transcript is a plain file, so this is how others know that the contribution under your name is yours. When the ceremony is over, check that your hash is in the final transcript.

Your secret exists only in memory while the command runs, and it is never printed or saved. For extra safety, use a computer that you can restart or wipe afterwards.

## Verify

Anyone can do this. It trusts neither the coordinator nor the contributors.

1. Install [circom 2.2.2](https://github.com/iden3/circom/releases/tag/v2.2.2) and compile the circuit yourself. Another version can build a different circuit file, and the check then fails.

    ```bash
    circom circuits/shuffle_verify.circom --r1cs --wasm --sym -o build
    ```

2. Put the published `transcript.json`, `shuffle_verify_final.zkey` and `verification_key.json` in `build/ceremony/`.
3. Run the check. The first run downloads the 604 MB phase 1 file.

    ```bash
    node scripts/ceremony.mjs verify
    ```

4. It ends with `VERIFIED` and the number of contributions. Then check what the command cannot know:
    - **The beacon** is the value that the named public source gave.
    - **The timing** was fair. The transcript that names the source, and the one that lists the last contribution, were both published before the value came out.
    - **The hashes** match the ones that the contributors published.
    - **At least one contributor** is someone you trust to have used a secret and lost it. No check can prove that from the files.

Trust what the command prints, not other text in `transcript.json`. The dates, the file hashes of the earlier keys and any extra fields are only the coordinator's notes, and the check of a finished ceremony does not cover them.

The command fails if any of these is true:

- The phase 1 file does not have the hash pinned in the script.
- The key was made from another circuit or another phase 1 file.
- A contribution is missing, changed, out of order or hidden, or is marked as a beacon.
- There are no contributions, or the last step is not the final beacon.
- The verification key does not belong to the final key.

## Coordinate

1. Compile the circuit, as in step 1 of [Verify](#verify).
2. Choose the public random value before anyone contributes. It must not exist yet, and nobody may be able to predict or control it. A future round of [drand](https://drand.love/) works well. Choose a round that falls after the last contribution.
3. Start the ceremony, and publish `transcript.json` so that the choice is on record:

    ```bash
    node scripts/ceremony.mjs start --beacon-source "drand quicknet round <number>"
    ```

4. Send `transcript.json` and the newest key to one contributor at a time. Two people cannot contribute to the same key.
5. Put the two files that come back in a new folder, then check and add them before the next person starts:

    ```bash
    node scripts/ceremony.mjs accept --from <folder>
    ```

    This refuses a transcript that changes anything you sent out, or that adds more than one contribution. If it fails, `build/ceremony/` is unchanged, so you can send the same files to someone else.

6. After the last contribution, publish `transcript.json` again **before** the chosen value comes out. Otherwise nobody can tell whether the last contributor already knew it.
7. When the value is out, apply it and check the result:

    ```bash
    node scripts/ceremony.mjs finalize --beacon <64 hex characters>
    node scripts/ceremony.mjs verify
    ```

8. Publish `transcript.json`, `shuffle_verify_final.zkey` and `verification_key.json`.

Putting the new key into use is a separate step: the dealer needs the new proving key, and the program needs the new verifying key and an upgrade.

### Rehearse

This runs the whole ceremony on one computer with three local contributors. It takes up to 20 minutes and 3 GB of disk space, and its key is not safe to use.

```bash
./scripts/rehearse_ceremony.sh
```

It stops if `build/rehearsal/` already holds a ceremony. Pass another folder name to run it again.

## The phase 1 file

Phase 1 is the part that every circuit can share, so this project uses a published one: [Perpetual Powers of Tau](https://github.com/privacy-scaling-explorations/perpetualpowersoftau), the 2^19 file after contribution 80 and its public beacon (`ppot_0080_19.ptau`).

That project does not publish a hash for this file. The hash in `scripts/ceremony.mjs` was computed from a copy that passed snarkjs's full check. To repeat that check yourself, which can take hours:

```bash
node scripts/ceremony.mjs phase1
node_modules/.bin/snarkjs powersoftau verify build/ppot_0080_19.ptau
```

It must end with `Powers of Tau Ok!`. That alone shows only that the file is sound, not where it came from. So also compare the beacon it prints with the one in the [project's README](https://github.com/privacy-scaling-explorations/perpetualpowersoftau#prepared-phase-2-files): the `randao_reveal` value from Ethereum slot 7,325,000, with 31 iterations.
