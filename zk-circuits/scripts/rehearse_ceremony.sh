#!/bin/bash
set -euo pipefail

# Rehearse the phase 2 ceremony on one machine with three local contributors.
# The result proves the tools work. It is not a safe key: one machine held
# every secret, and the beacon below is a fixed value, not a random one.
#
# Needs build/shuffle_verify.r1cs (see docs/wiki/operations/phase-2-ceremony.md).

cd "$(dirname "$0")/.."
DIR="${1:-build/rehearsal}"
BEACON=$(printf 'pushflip ceremony rehearsal' | sha256sum | cut -d' ' -f1)

node scripts/ceremony.mjs start --dir "$DIR" --beacon-source "REHEARSAL ONLY: sha256 of 'pushflip ceremony rehearsal'"
index=0
for name in "Rehearsal One" "Rehearsal Two" "Rehearsal Three"; do
    # Each contributor works in a folder of their own, as they would on their own computer.
    theirs="$DIR/contributor-$((index + 1))"
    mkdir "$theirs"
    cp "$DIR/transcript.json" "$DIR/shuffle_verify_000$index.zkey" "$theirs/"
    node scripts/ceremony.mjs contribute --dir "$theirs" --name "$name" < /dev/null
    node scripts/ceremony.mjs accept --dir "$DIR" --from "$theirs"
    index=$((index + 1))
done
node scripts/ceremony.mjs finalize --dir "$DIR" --beacon "$BEACON"
node scripts/ceremony.mjs verify --dir "$DIR"
