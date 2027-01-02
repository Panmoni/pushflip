/**
 * Look for cheating patterns in the program's on-chain events.
 *
 *   pnpm --dir scripts analyze:cheating --from 2027-01-01 --to 2027-01-31 --rpc <url>
 *
 * Read-only: it signs nothing and sends no transaction. Dates are UTC and
 * inclusive. The reports go to `scripts/reports/`, which git ignores because
 * they name wallets. Use an archival RPC node: one that has pruned old
 * transactions cannot tell who first funded a wallet.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { PUSHFLIP_PROGRAM_ID } from "@pushflip/client";
import {
  type Address,
  type Signature,
  address,
  createSolanaRpc,
} from "@solana/kit";

import {
  type Funding,
  type TransactionLogs,
  analyze,
  extractEvents,
  findFunder,
  parseDateRange,
  playersIn,
  toMarkdown,
} from "./lib/cheat-analysis.js";
import { fail, info, ok, retry } from "./lib/script-helpers.js";

const REPORT_DIR = join(import.meta.dirname, "reports");
const PAGE_SIZE = 1000;
const CONCURRENCY = 5;
/** Backs off for up to a minute, which outlasts a public node's rate limit. */
const RPC_ATTEMPTS = 8;
/** Wallets with a longer history than this get an "unknown" funder. */
const MAX_FUNDING_PAGES = 10;
/** How many of a wallet's oldest transactions to search for its first SOL. */
const FUNDING_SEARCH_DEPTH = 10;

type Rpc = ReturnType<typeof createSolanaRpc>;

/** One page of signatures, newest first. */
function signaturePage(rpc: Rpc, account: Address, before?: Signature) {
  return retry(
    "getSignaturesForAddress",
    () =>
      rpc
        .getSignaturesForAddress(account, {
          commitment: "finalized",
          limit: PAGE_SIZE,
          ...(before ? { before } : {}),
        })
        .send(),
    RPC_ATTEMPTS
  );
}

/** Successful program transactions in the range, oldest first. */
async function fetchTransactions(
  rpc: Rpc,
  range: { from: number; to: number }
): Promise<{ transactions: TransactionLogs[]; warnings: string[] }> {
  const wanted: Signature[] = [];
  let undated = 0;
  let before: Signature | undefined;
  for (;;) {
    const page = await signaturePage(rpc, address(PUSHFLIP_PROGRAM_ID), before);
    for (const { signature, blockTime, err } of page) {
      if (err !== null) {
        continue;
      }
      if (blockTime === null) {
        undated += 1;
      } else if (
        Number(blockTime) >= range.from &&
        Number(blockTime) <= range.to
      ) {
        wanted.push(signature);
      }
    }
    const last = page.at(-1);
    const pastStart = page.some(
      (s) => s.blockTime !== null && Number(s.blockTime) < range.from
    );
    if (!last || page.length < PAGE_SIZE || pastStart) {
      break;
    }
    before = last.signature;
  }
  wanted.reverse();
  info(`${wanted.length} program transactions in range`);

  const transactions: TransactionLogs[] = [];
  let unreadable = 0;
  for (let i = 0; i < wanted.length; i += CONCURRENCY) {
    const batch = await Promise.all(
      wanted.slice(i, i + CONCURRENCY).map(async (signature) => ({
        signature,
        tx: await retry(
          "getTransaction",
          () =>
            rpc
              .getTransaction(signature, {
                commitment: "finalized",
                encoding: "json",
                maxSupportedTransactionVersion: 0,
              })
              .send(),
          RPC_ATTEMPTS
        ),
      }))
    );
    for (const { signature, tx } of batch) {
      const logs = tx?.meta?.logMessages;
      if (!(tx && logs) || logs.includes("Log truncated")) {
        unreadable += 1;
      }
      if (tx && logs) {
        transactions.push({
          blockTime: tx.blockTime === null ? null : Number(tx.blockTime),
          logs,
          signature,
          slot: tx.slot,
        });
      }
    }
  }

  const warnings: string[] = [];
  if (undated > 0) {
    warnings.push(`${undated} transactions have no block time and were skipped.`);
  }
  if (unreadable > 0) {
    warnings.push(
      `${unreadable} transactions have missing or cut-off logs, so some events may be absent.`
    );
  }
  return { transactions, warnings };
}

async function findFirstFunder(rpc: Rpc, wallet: Address): Promise<Funding> {
  let oldest: Signature[] = [];
  let before: Signature | undefined;
  for (let pages = 0; ; pages++) {
    if (pages === MAX_FUNDING_PAGES) {
      return { reason: "history too long", status: "unknown" };
    }
    const page = await signaturePage(rpc, wallet, before);
    const succeeded = page.filter((s) => s.err === null);
    oldest = [...oldest, ...succeeded.map((s) => s.signature)].slice(
      -FUNDING_SEARCH_DEPTH
    );
    const last = page.at(-1);
    if (!last || page.length < PAGE_SIZE) {
      break;
    }
    before = last.signature;
  }

  for (const signature of oldest.reverse()) {
    const tx = await retry(
      "getTransaction",
      () =>
        rpc
          .getTransaction(signature, {
            commitment: "finalized",
            encoding: "jsonParsed",
            maxSupportedTransactionVersion: 0,
          })
          .send(),
      RPC_ATTEMPTS
    );
    if (!tx) {
      // A later transfer might not be the first, so do not guess.
      return { reason: "oldest transactions unavailable", status: "unknown" };
    }
    const funder = findFunder(
      [
        ...tx.transaction.message.instructions,
        ...(tx.meta?.innerInstructions ?? []).flatMap((i) => i.instructions),
      ],
      wallet
    );
    if (funder) {
      return { funder, status: "found" };
    }
  }
  return { reason: "no incoming SOL transfer found", status: "unknown" };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      from: { type: "string" },
      rpc: { type: "string" },
      to: { type: "string" },
    },
  });
  const { from, to, rpc: url } = values;
  if (!(from && to && url)) {
    fail("Usage: analyze:cheating --from <YYYY-MM-DD> --to <YYYY-MM-DD> --rpc <url>");
  }
  const range = parseDateRange(from, to);
  const rpc = createSolanaRpc(url);

  const { transactions, warnings } = await fetchTransactions(rpc, range);
  const events = extractEvents(transactions);
  const players = playersIn(events);
  info(`${events.length} events from ${players.length} wallets`);

  const funding = new Map<string, Funding>();
  for (const player of players) {
    funding.set(player, await findFirstFunder(rpc, address(player)));
  }

  const report = analyze(events, funding);
  mkdirSync(REPORT_DIR, { recursive: true });
  const base = join(REPORT_DIR, `cheating-${from}-to-${to}`);
  writeFileSync(
    `${base}.json`,
    `${JSON.stringify({ from, to, warnings, ...report }, null, 2)}\n`
  );
  writeFileSync(`${base}.md`, toMarkdown(report, { from, to, warnings }));
  for (const warning of warnings) {
    info(`Warning: ${warning}`);
  }
  ok(`Wrote ${base}.md and ${base}.json`);
}

main().catch((e: unknown) => {
  fail(e instanceof Error ? e.message : String(e));
});
