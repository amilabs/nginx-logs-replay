/**
 * Pure parts of the pool builder: SQL text, stratification and the pool hash
 * input. The ClickHouse I/O lives in `src/pool-build.ts`.
 *
 * Sampling approach (measured on BSC, 98e9-row addressOperationsERC20):
 *  - big keys come from the primary index (`mergeTreeIndex`): granules per
 *    key × 8192 rows, a full census with no data reads;
 *  - small and medium keys come from a recent time window, then get an exact
 *    `count()` by primary key, in batches;
 *  - an exact count is NEVER run for a key the census lists: one whale batch
 *    reads billions of rows. Census keys keep the index estimate (flagged
 *    `est`); it is off by up to one granule per part, which only matters at
 *    the border between two decades.
 */

import type { PoolEntry } from './types.ts';

export const GRANULE_ROWS = 8192;
/** Keys with at least this many index granules are listed by the census. */
export const CENSUS_MIN_GRANULES = 64;
export const ZERO_ADDRESS = '0000000000000000000000000000000000000000';

const HEX40 = /^[0-9a-f]{40}$/;
const NAME = /^[A-Za-z0-9_]+$/;

function ident(name: string): string {
  if (!NAME.test(name)) throw new Error(`unsafe identifier: ${name}`);
  return name;
}

function hexList(keys: readonly string[]): string {
  return keys
    .map((key) => {
      if (!HEX40.test(key)) throw new Error(`unsafe key: ${key}`);
      return `unhex('${key}')`;
    })
    .join(',');
}

/** Every key with >= CENSUS_MIN_GRANULES granules, with its estimated row count. */
export function censusSql(db: string, table: string, column: string): string {
  return `SELECT lower(hex(${ident(column)})) AS k, count() * ${GRANULE_ROWS} AS est FROM mergeTreeIndex('${ident(db)}', '${ident(table)}') GROUP BY ${ident(column)} HAVING count() >= ${CENSUS_MIN_GRANULES} FORMAT JSONEachRow`;
}

/** Addresses active in the last hour, sampled evenly across decades of their in-window activity. */
export function addressCandidatesSql(db: string, seed: string, perBucket: number): string {
  if (!NAME.test(seed)) throw new Error(`unsafe seed: ${seed}`);
  return (
    `SELECT lower(hex(a)) AS k FROM (SELECT a, count() AS c FROM ${ident(db)}.contractOperationsERC20 ARRAY JOIN [from, to] AS a ` +
    `WHERE timestamp >= now() - INTERVAL 1 HOUR AND status = 1 GROUP BY a) ` +
    `ORDER BY cityHash64(a, '${seed}') LIMIT ${Math.floor(perBucket)} BY least(toUInt8(floor(log10(c))), 4) FORMAT JSONEachRow`
  );
}

/** Token contracts with transfers in the last hour. */
export function tokenCandidatesSql(db: string, seed: string, limit: number): string {
  if (!NAME.test(seed)) throw new Error(`unsafe seed: ${seed}`);
  return (
    `SELECT lower(hex(contract)) AS k FROM ${ident(db)}.contractOperationsERC20 ` +
    `WHERE timestamp >= now() - INTERVAL 1 HOUR AND contract != unhex('${ZERO_ADDRESS}') GROUP BY contract ` +
    `ORDER BY cityHash64(contract, '${seed}') LIMIT ${Math.floor(limit)} FORMAT JSONEachRow`
  );
}

/** Exact row count per key; the caller guarantees every key is small. */
export function exactCountSql(db: string, table: string, column: string, keys: readonly string[]): string {
  return `SELECT lower(hex(${ident(column)})) AS k, count() AS n FROM ${ident(db)}.${ident(table)} WHERE ${ident(column)} IN (${hexList(keys)}) GROUP BY ${ident(column)} FORMAT JSONEachRow`;
}

export function lastBlockSql(db: string): string {
  return `SELECT max(blockNumber) AS b FROM ${ident(db)}.contractOperationsERC20 WHERE timestamp >= now() - INTERVAL 10 MINUTE FORMAT JSONEachRow`;
}

/** Transactions of a block range classified by their operation rows; `perClass` hashes per class. */
export function txClassesSql(db: string, fromBlock: number, toBlock: number, perClass: number): string {
  const zero = `unhex('${ZERO_ADDRESS}')`;
  return (
    `SELECT cls, groupArray(${Math.floor(perClass)})(lower(hex(dictGet('${ident(db)}.btxDict', 'hash', (blockNumber, txi))))) AS hashes FROM (` +
    `SELECT blockNumber, toUInt32(bitAnd(bitShiftRight(txOpNum, 32), 0x7FFFFFFF)) AS txi, ` +
    `countIf(contract = ${zero}) AS nat, countIf(contract != ${zero}) AS tok, ` +
    `anyIf(reinterpretAsUInt256(reverse(value)) > 0, contract = ${zero} AND bitAnd(txOpNum, 0xFFFF) = 0) AS natval, ` +
    `max(extra = 'createContract') AS cc ` +
    `FROM ${ident(db)}.contractOperationsERC20 WHERE timestamp >= now() - INTERVAL 3 HOUR AND blockNumber BETWEEN ${Math.floor(fromBlock)} AND ${Math.floor(toBlock)} ` +
    `GROUP BY blockNumber, txi) ` +
    `GROUP BY multiIf(cc, 'create', tok = 0 AND natval, 'native', tok = 0, 'call', tok <= 2, 'erc20_small', tok < 20, 'erc20_mid', 'erc20_big') AS cls FORMAT JSONEachRow`
  );
}

/** Size decade of a count: 0 -> `1e0`, 4321 -> `1e3`. */
export function stratumOf(n: number): string {
  return `1e${n < 1 ? 0 : Math.floor(Math.log10(n))}`;
}

/** Deterministic order independent of the database order (FNV-1a over seed + key). */
export function seededOrder(keys: readonly string[], seed: string): string[] {
  const rank = (key: string): number => {
    let state = 2166136261;
    const text = `${seed}:${key}`;
    for (let i = 0; i < text.length; i += 1) {
      state ^= text.charCodeAt(i);
      state = Math.imul(state, 16777619) >>> 0;
    }
    return state;
  };
  return [...keys].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/** Groups entries into size strata, at most `perStratum` each, in the given order. */
export function stratify(entries: readonly PoolEntry[], perStratum: number): Record<string, PoolEntry[]> {
  const out: Record<string, PoolEntry[]> = {};
  for (const entry of entries) {
    if (entry.n === undefined || entry.n < 1) continue;
    const name = stratumOf(entry.n);
    const list = (out[name] ??= []);
    if (list.length < perStratum) list.push(entry);
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => Number(a) - Number(b)));
}

export function chunk<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}
