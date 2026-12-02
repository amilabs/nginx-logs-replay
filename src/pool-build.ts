/**
 * Builds the key pool of the stand bench from a real ClickHouse database.
 *
 *   node src/pool-build.ts --stand stands/bsc-dev.json --out pools/bsc.json [--seed s1] [--per-stratum 200]
 *   node src/pool-build.ts --ch http://cl32.amilabs.net:8123 --db bsc --chain bsc --out pools/bsc.json
 *
 * With `--stand` the ClickHouse endpoint, database and chain come from the
 * stand file (`pool.clickhouse`, `pool.db`, `chain`).
 *
 * SELECT-only, and gentle: every query is bounded, runs with tight limits and
 * carries `log_comment=stand-bench-pool`. Credentials, if any, come from
 * CH_USER / CH_PASSWORD.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  addressCandidatesSql,
  censusSql,
  chunk,
  exactCountSql,
  lastBlockSql,
  seededOrder,
  stratify,
  tokenCandidatesSql,
  txClassesSql,
  ZERO_ADDRESS,
} from './lib/bench/pool.ts';
import type { PoolEntry, PoolFile, Stand } from './lib/bench/types.ts';

const LIMITS = {
  max_execution_time: '20',
  max_threads: '4',
  max_memory_usage: '4000000000',
  readonly: '2',
  log_comment: 'stand-bench-pool',
  wait_end_of_query: '1',
};

interface Cost {
  queries: number;
  readRows: number;
  elapsedMs: number;
}

function fail(message: string): never {
  console.error(`pool-build: ${message}`);
  process.exit(2);
}

function createClient(baseUrl: string, cost: Cost) {
  const params = new URLSearchParams(LIMITS).toString();
  const headers: Record<string, string> = {};
  if (process.env.CH_USER) headers['X-ClickHouse-User'] = process.env.CH_USER;
  if (process.env.CH_PASSWORD) headers['X-ClickHouse-Key'] = process.env.CH_PASSWORD;
  return async function query<T>(sql: string): Promise<T[]> {
    const started = Date.now();
    const res = await fetch(`${baseUrl}/?${params}`, { method: 'POST', body: sql, headers, signal: AbortSignal.timeout(40000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`ClickHouse ${res.status}: ${text.slice(0, 300)}`);
    cost.queries += 1;
    cost.elapsedMs += Date.now() - started;
    try {
      const summary = JSON.parse(res.headers.get('x-clickhouse-summary') ?? '{}') as { read_rows?: string };
      cost.readRows += Number(summary.read_rows ?? 0);
    } catch {
      // the summary header is informational only
    }
    return text
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as T);
  };
}

type Query = ReturnType<typeof createClient>;

interface SizedOptions {
  readonly db: string;
  readonly table: string;
  readonly column: string;
  readonly candidates: readonly string[];
  readonly seed: string;
  readonly perStratum: number;
}

/**
 * Size-stratified keys of one table: the census gives the big keys, the
 * candidates (minus the census) are counted exactly.
 */
async function sizedKeys(query: Query, options: SizedOptions): Promise<Record<string, PoolEntry[]>> {
  const census = await query<{ k: string; est: string | number }>(censusSql(options.db, options.table, options.column));
  const big = new Map(census.filter((row) => row.k !== ZERO_ADDRESS).map((row) => [row.k, Number(row.est)]));
  const entries: PoolEntry[] = [];

  // Big keys: the index estimate is the size; an exact count would read billions of rows.
  for (const key of seededOrder([...big.keys()], options.seed)) {
    entries.push({ k: `0x${key}`, n: big.get(key) ?? 0, est: true });
  }

  // Small and medium keys: window candidates that the census does not list.
  const small = options.candidates.filter((key) => key !== ZERO_ADDRESS && !big.has(key));
  for (const batch of chunk(small, 100)) {
    const rows = await query<{ k: string; n: string | number }>(exactCountSql(options.db, options.table, options.column, batch));
    for (const row of rows) entries.push({ k: `0x${row.k}`, n: Number(row.n) });
  }
  return stratify(entries, options.perStratum);
}

async function txKeys(query: Query, db: string, perClass: number): Promise<Record<string, PoolEntry[]>> {
  const [last] = await query<{ b: string | number }>(lastBlockSql(db));
  const head = Number(last?.b ?? 0);
  if (!head) throw new Error('no recent blocks found: is the scanner writing to this database?');
  const out: Record<string, PoolEntry[]> = {};
  // Three separate block ranges behind the head, so the hashes are not all from one minute.
  for (const back of [400, 1400, 2400]) {
    const rows = await query<{ cls: string; hashes: string[] }>(txClassesSql(db, head - back - 200, head - back, perClass));
    for (const row of rows) {
      const list = (out[row.cls] ??= []);
      for (const hash of row.hashes) {
        if (/^[0-9a-f]{64}$/.test(hash) && list.length < perClass) list.push({ k: `0x${hash}` });
      }
    }
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      stand: { type: 'string' },
      ch: { type: 'string' },
      db: { type: 'string' },
      chain: { type: 'string' },
      out: { type: 'string' },
      seed: { type: 'string', default: 's1' },
      'per-stratum': { type: 'string', default: '200' },
    },
  });
  if (values.stand) {
    let stand: Stand;
    try {
      stand = JSON.parse(readFileSync(values.stand, 'utf8')) as Stand;
    } catch (error) {
      fail(`cannot read the stand file ${values.stand}: ${String(error)}`);
    }
    if (!stand.pool) fail(`stand file ${values.stand} has no "pool" section (clickhouse, db)`);
    values.ch ??= stand.pool.clickhouse;
    values.db ??= stand.pool.db;
    values.chain ??= stand.chain;
  }
  if (!values.ch || !values.db || !values.chain || !values.out) {
    fail('usage: node src/pool-build.ts (--stand <stand.json> | --ch <http://host:8123> --db <database> --chain <name>) --out <pool.json> [--seed s1] [--per-stratum 200]');
  }
  const perStratum = Number(values['per-stratum']);
  if (!Number.isInteger(perStratum) || perStratum < 1) fail('--per-stratum must be a positive integer');
  const seed = values.seed ?? 's1';
  const cost: Cost = { queries: 0, readRows: 0, elapsedMs: 0 };
  const query = createClient(values.ch.replace(/\/$/, ''), cost);
  const db = values.db;

  const addressCandidates = (await query<{ k: string }>(addressCandidatesSql(db, seed, perStratum * 4))).map((row) => row.k);
  const address = await sizedKeys(query, { db, table: 'addressOperationsERC20', column: 'address', candidates: addressCandidates, seed, perStratum });
  const tokenCandidates = (await query<{ k: string }>(tokenCandidatesSql(db, seed, perStratum * 8))).map((row) => row.k);
  const token = await sizedKeys(query, { db, table: 'contractOperationsERC20', column: 'contract', candidates: tokenCandidates, seed, perStratum });
  const tx = await txKeys(query, db, perStratum);

  const pools = { address, token, tx };
  const hash = createHash('sha256').update(JSON.stringify(pools)).digest('hex').slice(0, 8);
  const file: PoolFile = {
    version: 1,
    chain: values.chain,
    source: `${new URL(values.ch).host}/${db}`,
    builtAt: new Date().toISOString().slice(0, 19) + 'Z',
    seed,
    hash,
    pools,
  };
  mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
  writeFileSync(values.out, JSON.stringify(file));

  console.log(`pool ${hash} written to ${values.out}`);
  for (const [name, strata] of Object.entries(pools)) {
    console.log(`  ${name}: ${Object.entries(strata).map(([stratum, list]) => `${stratum}=${list.length}`).join(' ')}`);
  }
  console.log(`  cost: ${cost.queries} queries, ${(cost.readRows / 1e6).toFixed(1)}M rows read, ${(cost.elapsedMs / 1000).toFixed(1)} s`);
}

await main().catch((error: unknown) => fail(String(error)));
