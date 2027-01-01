#!/bin/bash
set -euo pipefail

# Trusted setup for the shuffle_verify circuit
# This uses a test-only ceremony. Production requires a real MPC ceremony.
# The tools for the real one: scripts/ceremony.mjs, docs/wiki/operations/phase-2-ceremony.md

cd "$(dirname "$0")/.."
export PATH="$PWD/node_modules/.bin:$PATH"

BUILD_DIR="build"
CIRCUIT="shuffle_verify"
PTAU="$BUILD_DIR/ppot_0080_19.ptau"  # 2^19 = 524288 constraints (circuit has ~362K)

echo "=== Phase 1: published Powers of Tau ==="
# Downloads the file if it is missing, and stops if its hash is wrong.
node scripts/ceremony.mjs phase1

echo ""
echo "=== Phase 2: Circuit-specific setup (test only) ==="
snarkjs groth16 setup "$BUILD_DIR/${CIRCUIT}.r1cs" "$PTAU" "$BUILD_DIR/${CIRCUIT}_0000.zkey"
snarkjs zkey contribute "$BUILD_DIR/${CIRCUIT}_0000.zkey" "$BUILD_DIR/${CIRCUIT}_final.zkey" \
    --name="test contribution" -v -e="more random entropy"
snarkjs zkey export verificationkey "$BUILD_DIR/${CIRCUIT}_final.zkey" "$BUILD_DIR/verification_key.json"

echo ""
echo "=== Setup complete ==="
echo "Verification key: $BUILD_DIR/verification_key.json"
echo "Proving key: $BUILD_DIR/${CIRCUIT}_final.zkey"
ls -lh "$BUILD_DIR/${CIRCUIT}_final.zkey" "$BUILD_DIR/verification_key.json"
