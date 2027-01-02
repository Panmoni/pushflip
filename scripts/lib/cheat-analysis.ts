/**
 * Cheat-pattern analysis over the program's `pushflip:<kind>:` log lines.
 *
 * Pure: no RPC, no filesystem. `analyze-cheating.ts` fetches the data and
 * writes the files. Every flag is a lead to look into, never proof.
 */

import {
  type GameEvent,
  PUSHFLIP_PROGRAM_ID,
  parseTransactionEvents,
} from "@pushflip/client";
import { type Address, address, getAddressDecoder } from "@solana/kit";

// --- Thresholds ---

/** A join this close to a deck commit, in seconds, is counted. */
export const COMMIT_WINDOW_SECONDS = 5;
/** Below this many rounds a win rate is reported but never flagged. */
export const MIN_ROUNDS = 20;
/** Below this many uses a burn-then-win rate is reported but never flagged. */
export const MIN_BURN_USES = 10;
/** Flag when luck alone would do this well less often than this. */
export const MAX_CHANCE = 0.01;
/** Joins just after a commit needed for a flag. */
export const MIN_JOINS_AFTER_COMMIT = 3;
/** Share of a wallet's joins that must be just after a commit for a flag. */
export const MIN_SHARE_AFTER_COMMIT = 0.25;
/** The markdown names this many wallets per list; the JSON names them all. */
const MAX_LISTED = 10;

// --- Types ---

export interface TransactionLogs {
  blockTime: number | null;
  logs: readonly string[];
  signature: string;
  slot: bigint;
}

export type Funding =
  | { status: "found"; funder: string }
  | { status: "unknown"; reason: string };

export type Flag =
  | "win-rate"
  | "scry-then-win"
  | "second-chance-then-win"
  | "shared-funder"
  | "join-after-commit";

export interface WinRecord {
  /** Chance of at least this many wins if every player at the table were equal. */
  chance: number;
  /** Average player's win rate in the same rounds. */
  expectedWinRate: number;
  rounds: number;
  winRate: number;
  wins: number;
}

export interface WalletReport {
  flags: Flag[];
  funding: Funding & {
    /** Other players first funded by the same address. */
    sharedWith: string[];
    /** The subset of `sharedWith` that sat in a round with this wallet. */
    playedWith: string[];
  };
  joins: { total: number; justAfterCommit: number; justBeforeCommit: number };
  overall: WinRecord;
  scry: WinRecord;
  secondChance: WinRecord;
  wallet: string;
}

export interface CheatReport {
  /** Rounds cut off by the date range, or missing some of their events. */
  incompleteRounds: number;
  rounds: number;
  wallets: WalletReport[];
}

interface Round {
  busted: Set<string>;
  playerCount: number;
  players: Set<string>;
  round: string;
  scry: Set<string>;
  secondChance: Set<string>;
  winner: string | null;
}

// --- Input ---

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SECONDS_PER_DAY = 86_400;

/** Two UTC dates, both inclusive, as Unix seconds. */
export function parseDateRange(
  from: string,
  to: string
): { from: number; to: number } {
  const start = parseDate(from);
  const end = parseDate(to) + SECONDS_PER_DAY - 1;
  if (end < start) {
    throw new Error(`--from ${from} is after --to ${to}`);
  }
  return { from: start, to: end };
}

function parseDate(value: string): number {
  const ms = DATE_RE.test(value) ? Date.parse(`${value}T00:00:00Z`) : Number.NaN;
  // The round trip rejects dates such as 2027-02-30, which Date rolls over.
  if (Number.isNaN(ms) || !new Date(ms).toISOString().startsWith(value)) {
    throw new Error(`"${value}" is not a date; use YYYY-MM-DD`);
  }
  return ms / 1000;
}

const INVOKE_RE = /^Program (\w+) invoke \[\d+\]$/;
const EXIT_RE = /^Program \w+ (?:success$|failed: )/;

/**
 * Read the events out of transactions, which must be oldest first.
 *
 * Any program can print a `pushflip:` line and name ours in its accounts, so
 * only lines printed while our program is the one running are kept. Otherwise
 * a cheater could forge a history for someone else.
 */
export function extractEvents(
  transactions: readonly TransactionLogs[]
): GameEvent[] {
  return transactions.flatMap(({ signature, slot, blockTime, logs }) => {
    const running: string[] = [];
    const own = logs.map((line) => {
      const invoked = INVOKE_RE.exec(line)?.[1];
      if (invoked !== undefined) {
        running.push(invoked);
      } else if (EXIT_RE.test(line)) {
        running.pop();
      } else if (running.at(-1) === PUSHFLIP_PROGRAM_ID) {
        return line;
      }
      return "";
    });
    return parseTransactionEvents(signature, slot, blockTime, own);
  });
}

/** Events carry pubkeys as 64 hex characters; people look up base58. */
function toAddress(hex: string | undefined): Address {
  if (hex === undefined || !/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error(`expected a 64-character hex pubkey, got "${hex}"`);
  }
  return getAddressDecoder().decode(Buffer.from(hex, "hex"));
}

/** Every wallet that did something in a game. */
export function playersIn(events: readonly GameEvent[]): string[] {
  const players = events.flatMap((e) =>
    e.fields.player === undefined ? [] : [toAddress(e.fields.player)]
  );
  return [...new Set(players)].sort();
}

/**
 * What one transaction says about who first funded `wallet`, or null when the
 * wallet was empty before and after it. Call it on the wallet's transactions,
 * oldest first, until it answers.
 *
 * A node that has pruned its history lists later transactions as the oldest.
 * The balance before the transaction gives that away.
 */
export function readFunding(
  tx: {
    accounts: readonly string[];
    instructions: readonly unknown[];
    postBalances: readonly bigint[];
    preBalances: readonly bigint[];
  },
  wallet: string
): Funding | null {
  const index = tx.accounts.indexOf(wallet);
  if ((tx.preBalances[index] ?? 0n) > 0n) {
    return { reason: "funded before the oldest history", status: "unknown" };
  }
  const funder = findFunder(tx.instructions, wallet);
  if (funder) {
    return { funder, status: "found" };
  }
  return (tx.postBalances[index] ?? 0n) > 0n
    ? { reason: "first SOL was not a plain transfer", status: "unknown" }
    : null;
}

/**
 * The sender of the first SOL to reach `wallet` in these parsed instructions.
 * Takes `unknown` because RPC nodes parse only the programs they know.
 */
function findFunder(
  instructions: readonly unknown[],
  wallet: string
): string | null {
  for (const instruction of instructions) {
    const { program, parsed } = instruction as {
      program?: string;
      parsed?: { info?: Record<string, unknown> };
    };
    const info = parsed?.info;
    if (program !== "system" || info === undefined) {
      continue;
    }
    // Transfers name a `destination`; account creations name a `newAccount`.
    const receiver = info.destination ?? info.newAccount;
    if (
      receiver === wallet &&
      typeof info.source === "string" &&
      info.source !== wallet &&
      Number(info.lamports) > 0
    ) {
      return address(info.source);
    }
  }
  return null;
}

// --- Rounds ---

/**
 * Rebuild finished rounds from events in chain order.
 *
 * A round ends only once every player has stayed, busted on a hit, or left,
 * so each player leaves at least one event. A head count that disagrees with
 * `start_round` therefore means events are missing, and the round is dropped.
 */
function rebuildRounds(events: readonly GameEvent[]): {
  incomplete: number;
  rounds: Round[];
} {
  const open = new Map<string, Round>();
  const rounds: Round[] = [];
  let incomplete = 0;

  for (const { kind, fields } of events) {
    const gameId = fields.game_id ?? "";
    const current = open.get(gameId);
    switch (kind) {
      case "start_round":
        incomplete += current ? 1 : 0;
        open.set(gameId, {
          busted: new Set(),
          playerCount: Number(fields.player_count),
          players: new Set(),
          round: fields.round ?? "",
          scry: new Set(),
          secondChance: new Set(),
          winner: null,
        });
        break;
      case "hit":
      case "stay":
      case "burn_scry":
      case "burn_second_chance":
      case "leave_game": {
        if (!current || fields.mid_round === "false") {
          break;
        }
        const player = toAddress(fields.player);
        // Only a busted player can use a second chance, and only a second
        // chance lets one play on. So read the use from the bust and what
        // follows it, which still works when the burn event is missing.
        if (current.busted.has(player) && kind !== "leave_game") {
          current.secondChance.add(player);
        }
        if (kind === "burn_second_chance") {
          break;
        }
        current.players.add(player);
        if (kind === "burn_scry") {
          current.scry.add(player);
        } else if (kind === "hit" && fields.bust === "true") {
          current.busted.add(player);
        }
        break;
      }
      case "end_round":
        open.delete(gameId);
        if (
          current?.round === fields.round &&
          current?.players.size === current?.playerCount &&
          current
        ) {
          current.winner =
            fields.all_busted === "true" ? null : toAddress(fields.winner);
          rounds.push(current);
        } else {
          incomplete += 1;
        }
        break;
      case "close_game":
        incomplete += current ? 1 : 0;
        open.delete(gameId);
        break;
      default:
        break;
    }
  }
  return { incomplete: incomplete + open.size, rounds };
}

// --- Signals ---

/**
 * Chance of `wins` or more when round i is won with probability `odds[i]`.
 * Exact rather than a normal approximation, which misleads at these sizes.
 */
export function chanceOfAtLeast(wins: number, odds: readonly number[]): number {
  // distribution[k] = chance of exactly k wins so far.
  let distribution = [1];
  for (const p of odds) {
    const next = new Array<number>(distribution.length + 1).fill(0);
    distribution.forEach((chance, k) => {
      next[k] = (next[k] ?? 0) + chance * (1 - p);
      next[k + 1] = (next[k + 1] ?? 0) + chance * p;
    });
    distribution = next;
  }
  return Math.min(
    1,
    distribution.slice(wins).reduce((sum, chance) => sum + chance, 0)
  );
}

function winRecord(wallet: string, rounds: readonly Round[]): WinRecord {
  const wins = rounds.filter((r) => r.winner === wallet).length;
  // Nobody wins an all-busted round, so the average player's rate there is 0.
  const odds = rounds.map((r) => (r.winner === null ? 0 : 1 / r.playerCount));
  const count = rounds.length;
  return {
    chance: chanceOfAtLeast(wins, odds),
    expectedWinRate: count ? odds.reduce((a, b) => a + b, 0) / count : 0,
    rounds: count,
    winRate: count ? wins / count : 0,
    wins,
  };
}

function isUnlikely(record: WinRecord, minRounds: number): boolean {
  return record.rounds >= minRounds && record.chance < MAX_CHANCE;
}

/**
 * Count joins near a deck commit in the same game. "After" and "before"
 * follow chain order, so two events in one second still sort correctly.
 * A join can be near both an earlier and a later commit.
 */
function countJoins(
  events: readonly GameEvent[]
): Map<string, WalletReport["joins"]> {
  const commits = events.flatMap((e, order) =>
    e.kind === "commit_deck" ? [{ ...e, order }] : []
  );
  const result = new Map<string, WalletReport["joins"]>();
  events.forEach((join, order) => {
    if (join.kind !== "join_round") {
      return;
    }
    const near = commits.filter(
      (c) =>
        c.fields.game_id === join.fields.game_id &&
        c.blockTime !== null &&
        join.blockTime !== null &&
        Math.abs(c.blockTime - join.blockTime) <= COMMIT_WINDOW_SECONDS
    );
    const wallet = toAddress(join.fields.player);
    const joins = result.get(wallet) ?? {
      justAfterCommit: 0,
      justBeforeCommit: 0,
      total: 0,
    };
    joins.total += 1;
    joins.justAfterCommit += near.some((c) => c.order < order) ? 1 : 0;
    joins.justBeforeCommit += near.some((c) => c.order > order) ? 1 : 0;
    result.set(wallet, joins);
  });
  return result;
}

/** `events` must be in chain order, as `extractEvents` returns them. */
export function analyze(
  events: readonly GameEvent[],
  fundingByWallet: ReadonlyMap<string, Funding>
): CheatReport {
  const { rounds, incomplete } = rebuildRounds(events);
  const joinsByWallet = countJoins(events);
  const players = playersIn(events);

  const wallets = players.map((wallet): WalletReport => {
    const played = rounds.filter((r) => r.players.has(wallet));
    const overall = winRecord(wallet, played);
    const scry = winRecord(
      wallet,
      played.filter((r) => r.scry.has(wallet))
    );
    const secondChance = winRecord(
      wallet,
      played.filter((r) => r.secondChance.has(wallet))
    );
    const joins = joinsByWallet.get(wallet) ?? {
      justAfterCommit: 0,
      justBeforeCommit: 0,
      total: 0,
    };

    const funding: Funding = fundingByWallet.get(wallet) ?? {
      reason: "not looked up",
      status: "unknown",
    };
    const sharedWith = players.filter((other) => {
      const theirs = fundingByWallet.get(other);
      return (
        other !== wallet &&
        funding.status === "found" &&
        theirs?.status === "found" &&
        theirs.funder === funding.funder
      );
    });
    const playedWith = sharedWith.filter((other) =>
      played.some((r) => r.players.has(other))
    );

    const flags: Flag[] = [];
    if (isUnlikely(overall, MIN_ROUNDS)) {
      flags.push("win-rate");
    }
    if (isUnlikely(scry, MIN_BURN_USES)) {
      flags.push("scry-then-win");
    }
    if (isUnlikely(secondChance, MIN_BURN_USES)) {
      flags.push("second-chance-then-win");
    }
    if (playedWith.length > 0) {
      flags.push("shared-funder");
    }
    if (
      joins.justAfterCommit >= MIN_JOINS_AFTER_COMMIT &&
      joins.justAfterCommit / joins.total >= MIN_SHARE_AFTER_COMMIT
    ) {
      flags.push("join-after-commit");
    }

    return {
      flags,
      funding: { ...funding, playedWith, sharedWith },
      joins,
      overall,
      scry,
      secondChance,
      wallet,
    };
  });

  wallets.sort(
    (a, b) =>
      b.flags.length - a.flags.length || a.overall.chance - b.overall.chance
  );
  return { incompleteRounds: incomplete, rounds: rounds.length, wallets };
}

// --- Markdown ---

const percent = (rate: number) => `${(rate * 100).toFixed(1)}%`;

function table(header: string[], rows: string[][]): string {
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [line(header), line(header.map(() => "---")), ...rows.map(line)].join(
    "\n"
  );
}

function winCells(record: WinRecord): string[] {
  if (record.rounds === 0) {
    return ["0", "0", "-", "-", "-"];
  }
  return [
    String(record.rounds),
    String(record.wins),
    percent(record.winRate),
    percent(record.expectedWinRate),
    record.chance.toPrecision(2),
  ];
}

export function toMarkdown(
  report: CheatReport,
  meta: { from: string; to: string; warnings: readonly string[] }
): string {
  const { wallets } = report;
  const flagged = wallets.filter((w) => w.flags.length > 0);
  const winHeader = ["Won", "Win rate", "Table average", "Chance by luck"];
  const list = (items: string[]) => {
    const extra = items.length - MAX_LISTED;
    return (
      [
        ...items.slice(0, MAX_LISTED),
        ...(extra > 0 ? [`and ${extra} more in the JSON report`] : []),
      ].join("<br>") || "-"
    );
  };

  return `${[
    "# Cheat-pattern report",
    `${meta.from} to ${meta.to} (UTC, inclusive). ${report.rounds} complete rounds, ${wallets.length} wallets, ${flagged.length} flagged.`,
    "A flag is a lead to look into, not proof of cheating. Good players win more, scry and second chance are meant to help, and a report on many wallets will flag a few by luck.",
    `${report.incompleteRounds} rounds were left out because the date range cut them off or some of their events are missing.`,
    ...meta.warnings.map((w) => `**Warning:** ${w}`),
    "## Flagged wallets",
    flagged.length
      ? table(
          ["Wallet", "Flags"],
          flagged.map((w) => [w.wallet, w.flags.join(", ")])
        )
      : "None.",
    "## Win rate",
    `Table average is the average player's win rate in the same rounds. Flagged from ${MIN_ROUNDS} rounds, when the chance by luck is under ${MAX_CHANCE}.`,
    table(
      ["Wallet", "Rounds", ...winHeader],
      wallets.map((w) => [w.wallet, ...winCells(w.overall)])
    ),
    "## Scry, then a win",
    `Rounds in which the wallet used scry. Flagged from ${MIN_BURN_USES} uses, when the chance by luck is under ${MAX_CHANCE}.`,
    table(
      ["Wallet", "Uses", ...winHeader],
      wallets.map((w) => [w.wallet, ...winCells(w.scry)])
    ),
    "## Second chance, then a win",
    `Rounds in which the wallet used second chance. Flagged from ${MIN_BURN_USES} uses, when the chance by luck is under ${MAX_CHANCE}.`,
    table(
      ["Wallet", "Uses", ...winHeader],
      wallets.map((w) => [w.wallet, ...winCells(w.secondChance)])
    ),
    "## First funder",
    "The address that first sent the wallet SOL. Flagged when wallets with the same funder sat in the same round. An exchange or a faucet funds many unrelated wallets, so check who the funder is.",
    table(
      ["Wallet", "First funder", "Same funder", "Same funder, same round"],
      wallets.map(({ wallet, funding }) => [
        wallet,
        funding.status === "found"
          ? funding.funder
          : `unknown: ${funding.reason}`,
        list(funding.sharedWith),
        list(funding.playedWith),
      ])
    ),
    `## Joins within ${COMMIT_WINDOW_SECONDS} seconds of a deck commit`,
    `Flagged from ${MIN_JOINS_AFTER_COMMIT} joins just after a commit, when they are at least ${percent(MIN_SHARE_AFTER_COMMIT)} of the wallet's joins. The dealer commits once enough players join, so joins just before one are normal.`,
    table(
      ["Wallet", "Joins", "Just after", "Just before"],
      wallets.map(({ wallet, joins }) => [
        wallet,
        String(joins.total),
        String(joins.justAfterCommit),
        String(joins.justBeforeCommit),
      ])
    ),
  ].join("\n\n")}\n`;
}
