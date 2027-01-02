import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PUSHFLIP_PROGRAM_ID } from "@pushflip/client";
import { getAddressDecoder } from "@solana/kit";

import {
  type Funding,
  type TransactionLogs,
  type WalletReport,
  analyze,
  chanceOfAtLeast,
  extractEvents,
  parseDateRange,
  readFunding,
  toMarkdown,
} from "./cheat-analysis.js";

const ALICE = "a1".repeat(32);
const BOB = "b2".repeat(32);
const CAROL = "c3".repeat(32);
const NOBODY = "00".repeat(32);
const OTHER_PROGRAM = "11111111111111111111111111111111";

const base58 = (hex: string) =>
  getAddressDecoder().decode(Buffer.from(hex, "hex"));

/** One transaction per event, as the chain would return it. */
function tx(
  event: string,
  blockTime = 0,
  program: string = PUSHFLIP_PROGRAM_ID
): TransactionLogs {
  return {
    blockTime,
    logs: [
      `Program ${program} invoke [1]`,
      `Program log: pushflip:${event}`,
      `Program ${program} success`,
    ],
    signature: "sig",
    slot: 1n,
  };
}

const hit = (player: string, round: number, bust: boolean) =>
  `hit:player=${player}|game_id=1|round=${round}|card_type=0|value=7|suit=2|bust=${bust}`;

/** A heads-up round: optional events, then both players stay. */
function playRound(
  n: number,
  winner: string,
  burns: string[] = [],
  players = [ALICE, BOB]
): TransactionLogs[] {
  return [
    tx(`start_round:game_id=1|round=${n}|player_count=${players.length}`),
    ...burns.map((b) => tx(b)),
    ...players.map((p) => tx(`stay:player=${p}|game_id=1|round=${n}|score=9`)),
    tx(
      `end_round:game_id=1|round=${n}|winner=${winner}|pot=5|all_busted=${winner === NOBODY}`
    ),
  ];
}

/** `count` rounds, of which Alice wins the first `aliceWins`. */
function playRounds(
  count: number,
  aliceWins: number,
  burns: (n: number) => string[] = () => []
): TransactionLogs[] {
  return Array.from({ length: count }, (_, i) =>
    playRound(i + 1, i < aliceWins ? ALICE : BOB, burns(i + 1))
  ).flat();
}

function report(
  transactions: TransactionLogs[],
  funding = new Map<string, Funding>()
) {
  return analyze(extractEvents(transactions), funding);
}

function walletIn(
  transactions: TransactionLogs[],
  hex: string,
  funding?: Map<string, Funding>
): WalletReport {
  const found = report(transactions, funding).wallets.find(
    (w) => w.wallet === base58(hex)
  );
  assert.ok(found);
  return found;
}

describe("win rate", () => {
  it("normal: winning about half of heads-up rounds is not flagged", () => {
    const alice = walletIn(playRounds(20, 11), ALICE);
    assert.equal(alice.overall.rounds, 20);
    assert.equal(alice.overall.winRate, 0.55);
    assert.equal(alice.overall.expectedWinRate, 0.5);
    assert.deepEqual(alice.flags, []);
  });

  it("suspicious: winning 18 of 20 heads-up rounds is flagged", () => {
    const txs = playRounds(20, 18);
    assert.deepEqual(walletIn(txs, ALICE).flags, ["win-rate"]);
    assert.deepEqual(walletIn(txs, BOB).flags, []);
  });

  it("does not flag a perfect record over too few rounds", () => {
    assert.deepEqual(walletIn(playRounds(19, 19), ALICE).flags, []);
  });

  it("counts an all-busted round as a win for nobody", () => {
    const alice = walletIn(
      [...playRound(1, ALICE), ...playRound(2, NOBODY)],
      ALICE
    );
    assert.equal(alice.overall.rounds, 2);
    assert.equal(alice.overall.expectedWinRate, 0.25);
  });
});

describe("scry and second chance, then a win", () => {
  const scry = (n: number) => [`burn_scry:player=${ALICE}|game_id=1|round=${n}`];
  const bust = (n: number) => hit(ALICE, n, true);
  const logged = `burn_second_chance:player=${ALICE}|game_id=1`;
  const second = (n: number) => [bust(n), logged];

  it("normal: scry that wins half the time is not flagged", () => {
    const alice = walletIn(playRounds(10, 5, scry), ALICE);
    assert.equal(alice.scry.rounds, 10);
    assert.equal(alice.scry.wins, 5);
    assert.deepEqual(alice.flags, []);
  });

  it("suspicious: scry that always wins is flagged", () => {
    const alice = walletIn(playRounds(10, 10, scry), ALICE);
    assert.equal(alice.secondChance.rounds, 0);
    assert.deepEqual(alice.flags, ["scry-then-win"]);
  });

  it("normal: second chance that wins half the time is not flagged", () => {
    const alice = walletIn(playRounds(10, 5, second), ALICE);
    assert.equal(alice.secondChance.wins, 5);
    assert.deepEqual(alice.flags, []);
  });

  it("suspicious: second chance that always wins is flagged", () => {
    const alice = walletIn(playRounds(10, 10, second), ALICE);
    assert.equal(alice.scry.rounds, 0);
    assert.deepEqual(alice.flags, ["second-chance-then-win"]);
  });

  it("counts a busted player who plays on, with no burn event", () => {
    const playsOn = (n: number) => [bust(n), hit(ALICE, n, false)];
    for (const burns of [playsOn, (n: number) => [bust(n)]]) {
      const alice = walletIn(playRounds(10, 10, burns), ALICE);
      assert.equal(alice.secondChance.rounds, 10);
      assert.deepEqual(alice.flags, ["second-chance-then-win"]);
    }
  });

  it("counts a player who leaves mid-round, then plays on and wins", () => {
    const leave = `leave_game:player=${ALICE}|game_id=1|mid_round=true`;
    const alice = walletIn(playRounds(10, 10, () => [leave, logged]), ALICE);
    assert.equal(alice.secondChance.wins, 10);
    assert.deepEqual(alice.flags, ["second-chance-then-win"]);
  });

  it("does not count a busted player who never plays on", () => {
    const txs = playRound(1, BOB, [bust(1), logged]);
    // Drop Alice's stay, which follows the start, the bust and the burn.
    const alice = walletIn(
      txs.filter((_, i) => i !== 3),
      ALICE
    );
    assert.equal(alice.overall.rounds, 1);
    assert.equal(alice.secondChance.rounds, 0);
  });

  it("does not count a logged second chance without a bust", () => {
    const alice = walletIn(
      playRound(1, ALICE, [hit(ALICE, 1, false), logged]),
      ALICE
    );
    assert.equal(alice.secondChance.rounds, 0);
  });
});

describe("first funder", () => {
  const fundedBy = (entries: [string, string][]) =>
    new Map<string, Funding>(
      entries.map(([hex, funder]) => [
        base58(hex),
        { funder, status: "found" },
      ])
    );

  it("normal: different funders are not flagged", () => {
    const funding = fundedBy([
      [ALICE, "funder1"],
      [BOB, "funder2"],
    ]);
    const alice = walletIn(playRound(1, ALICE), ALICE, funding);
    assert.deepEqual(alice.funding.sharedWith, []);
    assert.deepEqual(alice.flags, []);
  });

  it("suspicious: one funder behind two players in a round is flagged", () => {
    const funding = fundedBy([
      [ALICE, "funder1"],
      [BOB, "funder1"],
    ]);
    const alice = walletIn(playRound(1, ALICE), ALICE, funding);
    assert.deepEqual(alice.funding.playedWith, [base58(BOB)]);
    assert.deepEqual(alice.flags, ["shared-funder"]);
  });

  it("lists, but does not flag, a shared funder who never met", () => {
    const funding = fundedBy([
      [ALICE, "funder1"],
      [CAROL, "funder1"],
    ]);
    const txs = [
      ...playRound(1, ALICE),
      tx(`join_round:player=${CAROL}|game_id=9|stake=1|player_count=1`),
    ];
    const alice = walletIn(txs, ALICE, funding);
    assert.deepEqual(alice.funding.sharedWith, [base58(CAROL)]);
    assert.deepEqual(alice.flags, []);
  });

  it("does not treat two unknown funders as the same one", () => {
    assert.deepEqual(walletIn(playRound(1, ALICE), ALICE).flags, []);
  });

  const wallet = base58(ALICE);
  const source = base58(BOB);
  const system = (info: object) => ({ parsed: { info }, program: "system" });
  const transfer = system({ destination: wallet, lamports: 5n, source });
  /** A transaction that takes the wallet's balance from `pre` to `post`. */
  const read = (pre: bigint, post: bigint, instructions: unknown[]) =>
    readFunding(
      {
        accounts: [source, wallet],
        instructions,
        postBalances: [50n, post],
        preBalances: [99n, pre],
      },
      wallet
    );

  it("finds the sender of a transfer or an account creation", () => {
    const other = { data: "", programId: OTHER_PROGRAM };
    const found = { funder: source, status: "found" };
    assert.deepEqual(read(0n, 5n, [other, transfer]), found);
    assert.deepEqual(
      read(0n, 5n, [system({ lamports: 5n, newAccount: wallet, source })]),
      found
    );
  });

  it("does not name a later top-up as the first funder", () => {
    assert.equal(read(7n, 12n, [transfer])?.status, "unknown");
  });

  it("does not guess when the first SOL was not a plain transfer", () => {
    assert.equal(read(0n, 5n, [])?.status, "unknown");
  });

  it("keeps looking past a transaction that brought no SOL", () => {
    const outgoing = system({ destination: source, lamports: 5n, source: wallet });
    const empty = system({ destination: wallet, lamports: 0n, source });
    assert.equal(read(0n, 0n, [outgoing, empty]), null);
  });
});

describe("joins near a deck commit", () => {
  const commit = (at: number, game = 1) =>
    tx(`commit_deck:game_id=${game}|round=1|merkle_root=${NOBODY}`, at);
  const joinAt = (at: number) =>
    tx(`join_round:player=${ALICE}|game_id=1|stake=1|player_count=1`, at);

  it("normal: joins before a commit, or well after one, are not flagged", () => {
    const txs = [100, 200, 300].flatMap((t) => [
      joinAt(t - 2),
      commit(t),
      joinAt(t + 6),
    ]);
    const alice = walletIn(txs, ALICE);
    assert.deepEqual(alice.joins, {
      justAfterCommit: 0,
      justBeforeCommit: 3,
      total: 6,
    });
    assert.deepEqual(alice.flags, []);
  });

  it("suspicious: repeated joins within 5 seconds after are flagged", () => {
    const txs = [
      [commit(100), joinAt(100)],
      [commit(200), joinAt(203)],
      [commit(300), joinAt(305)],
    ].flat();
    const alice = walletIn(txs, ALICE);
    assert.equal(alice.joins.justAfterCommit, 3);
    assert.deepEqual(alice.flags, ["join-after-commit"]);
  });

  it("normal: a few such joins among many are not flagged", () => {
    const txs = [
      ...[100, 200, 300].flatMap((t) => [commit(t), joinAt(t + 1)]),
      ...Array.from({ length: 17 }, (_, i) => joinAt(1000 + i * 100)),
    ];
    const alice = walletIn(txs, ALICE);
    assert.equal(alice.joins.justAfterCommit, 3);
    assert.equal(alice.joins.total, 20);
    assert.deepEqual(alice.flags, []);
  });

  it("ignores a commit in another game", () => {
    const alice = walletIn([commit(100, 2), joinAt(101)], ALICE);
    assert.equal(alice.joins.justAfterCommit, 0);
  });
});

describe("reading the history", () => {
  it("ignores pushflip lines printed by another program", () => {
    const forged = tx(
      `join_round:player=${ALICE}|game_id=1|stake=1|player_count=1`,
      0,
      OTHER_PROGRAM
    );
    assert.deepEqual(extractEvents([forged]), []);
  });

  it("keeps our line after a nested call returns", () => {
    const events = extractEvents([
      {
        blockTime: 0,
        logs: [
          `Program ${PUSHFLIP_PROGRAM_ID} invoke [1]`,
          `Program ${OTHER_PROGRAM} invoke [2]`,
          "Program log: pushflip:close_game:game_id=7",
          `Program ${OTHER_PROGRAM} success`,
          "Program log: pushflip:close_game:game_id=8",
          `Program ${PUSHFLIP_PROGRAM_ID} success`,
        ],
        signature: "sig",
        slot: 1n,
      },
    ]);
    assert.deepEqual(
      events.map((e) => e.fields.game_id),
      ["8"]
    );
  });

  it("leaves out rounds that are cut off or missing a player", () => {
    const noStart = playRound(1, ALICE).slice(1);
    const missingStay = playRound(2, ALICE).filter((_, i) => i !== 1);
    const noEnd = playRound(3, ALICE).slice(0, -1);
    const result = report([...noStart, ...missingStay, ...noEnd]);
    assert.equal(result.rounds, 0);
    assert.equal(result.incompleteRounds, 3);
  });

  it("takes the head count from hits, stays and leaves only", () => {
    const txs = playRound(1, ALICE, [
      `burn_second_chance:player=${CAROL}|game_id=1`,
    ]);
    assert.equal(walletIn(txs, ALICE).overall.rounds, 1);
    assert.equal(walletIn(txs, CAROL).overall.rounds, 0);
  });

  it("counts a player whose only event is a bust", () => {
    const txs = playRound(1, ALICE);
    txs[2] = tx(hit(BOB, 1, true));
    const bob = walletIn(txs, BOB);
    assert.equal(bob.overall.rounds, 1);
    assert.equal(bob.secondChance.rounds, 0);
  });

  it("counts a player who leaves mid-round", () => {
    const txs = playRound(1, ALICE);
    txs[2] = tx(`leave_game:player=${BOB}|game_id=1|mid_round=true`);
    assert.equal(walletIn(txs, BOB).overall.rounds, 1);
  });
});

describe("helpers", () => {
  it("computes exact odds", () => {
    assert.equal(chanceOfAtLeast(0, []), 1);
    assert.equal(chanceOfAtLeast(2, [0.5, 0.5]), 0.25);
    assert.equal(chanceOfAtLeast(1, [0.5, 0.25]), 0.625);
  });

  it("reads an inclusive UTC date range and rejects bad ones", () => {
    assert.deepEqual(parseDateRange("1970-01-02", "1970-01-02"), {
      from: 86_400,
      to: 172_799,
    });
    assert.throws(() => parseDateRange("2027-02-30", "2027-03-01"));
    assert.throws(() => parseDateRange("01/02/2027", "2027-03-01"));
    assert.throws(() => parseDateRange("2027-03-02", "2027-03-01"));
  });

  it("writes every wallet and warning into the markdown", () => {
    const markdown = toMarkdown(report(playRounds(20, 18)), {
      from: "2027-01-01",
      to: "2027-01-31",
      warnings: ["something is missing"],
    });
    assert.match(markdown, /20 complete rounds, 2 wallets, 1 flagged/);
    assert.match(markdown, /\*\*Warning:\*\* something is missing/);
    assert.ok(markdown.includes(`| ${base58(ALICE)} | win-rate |`));
    assert.ok(markdown.includes(`| ${base58(BOB)} | 20 | 2 | 10.0% | 50.0% |`));
  });
});
