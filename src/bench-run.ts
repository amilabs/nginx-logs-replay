/**
 * Node runner of the stand bench: one command for one run of one stand.
 *
 *   node src/bench-run.ts --stand stands/bsc-dev.json --pool pools/bsc.json [--slice 0] [--keys 5] [--only '^svc\.'] [--out out/run]
 *
 * Builds the plan, runs k6 with a JSON output, then writes `result.json`
 * and `summary.md` next to the raw data. No comparison, no history: the
 * output of a run is self-contained.
 */

import { spawnSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CASES } from './lib/bench/cases.ts';
import { renderMarkdown } from './lib/bench/markdown.ts';
import { buildPlan } from './lib/bench/plan.ts';
import { renderHtml } from './lib/bench/html.ts';
import { buildResult, type DebugRecord, type RequestRecord } from './lib/bench/report.ts';
import type { PoolFile, Stand } from './lib/bench/types.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fail(message: string): never {
  console.error(`stand-bench: ${message}`);
  process.exit(2);
}

function readJson<T>(file: string, what: string): T {
  if (!existsSync(file)) fail(`${what} file not found: ${file}`);
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch (error) {
    fail(`${what} file is not valid JSON: ${file} (${String(error)})`);
  }
}

/** `${VAR}` in the stand file is replaced from the environment, so keys stay out of the repo. */
function expandEnv(text: string): string {
  return text.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name: string) => {
    const value = process.env[name];
    if (value === undefined) fail(`environment variable ${name} is referenced by the stand file but not set`);
    return value;
  });
}

function findK6(): string {
  const candidates = [process.env.K6_BIN, 'k6', path.join(process.env.HOME ?? '', '.local', 'bin', 'k6')].filter((c): c is string => Boolean(c));
  for (const candidate of candidates) {
    if (spawnSync(candidate, ['version'], { encoding: 'utf8' }).status === 0) return candidate;
  }
  fail('k6 binary not found (set K6_BIN or install k6)');
}

function toolVersion(k6: string): Record<string, string> {
  const k6Version = spawnSync(k6, ['version'], { encoding: 'utf8' }).stdout.trim().split('\n')[0] ?? '';
  // In the image there is no repository: the commit comes from the build argument.
  const commit = process.env.TOOL_COMMIT || (spawnSync('git', ['-C', ROOT, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).stdout ?? '').trim();
  return { k6: k6Version, commit: commit || 'unknown', cases: String(CASES.length) };
}

function loadPerCpu(): number {
  return Math.round(((os.loadavg()[0] ?? 0) / Math.max(os.cpus().length, 1)) * 100) / 100;
}

interface RawPoint {
  type?: string;
  metric?: string;
  data?: { value?: number; tags?: Record<string, string> };
}

async function readRaw(file: string): Promise<{ requests: RequestRecord[]; debug: DebugRecord[] }> {
  const requests: RequestRecord[] = [];
  const debug: DebugRecord[] = [];
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.indexOf('"bench_') === -1) continue;
    let point: RawPoint;
    try {
      point = JSON.parse(line) as RawPoint;
    } catch {
      continue;
    }
    if (point.type !== 'Point' || !point.data) continue;
    const tags = point.data.tags ?? {};
    const value = point.data.value ?? 0;
    if (point.metric === 'bench_ms') {
      requests.push({
        case: tags.case ?? '',
        stratum: tags.stratum ?? '-',
        pass: (tags.pass ?? 'cold') as RequestRecord['pass'],
        ms: value,
        status: Number(tags.st ?? 0),
        ok: tags.ok === '1',
        ...(tags.i === undefined ? {} : { i: Number(tags.i) }),
        ...(tags.why ? { why: tags.why } : {}),
        ...(tags.bytes === undefined ? {} : { bytes: Number(tags.bytes) }),
      });
    } else if (point.metric === 'bench_dbg' && tags.i !== undefined) {
      debug.push({ i: Number(tags.i), pass: (tags.pass ?? 'cold') as DebugRecord['pass'], path: tags.path ?? '', kind: tags.kind ?? '', value });
    }
  }
  return { requests, debug };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      stand: { type: 'string' },
      pool: { type: 'string' },
      slice: { type: 'string', default: '0' },
      keys: { type: 'string', default: '5' },
      only: { type: 'string' },
      out: { type: 'string' },
      timeout: { type: 'string', default: '60000' },
    },
  });
  if (!values.stand || !values.pool) fail('usage: node src/bench-run.ts --stand <stand.json> --pool <pool.json> [--slice N] [--keys N] [--only regex] [--out dir]');

  const stand = JSON.parse(expandEnv(JSON.stringify(readJson<Stand>(values.stand, 'stand')))) as Stand;
  const pool = readJson<PoolFile>(values.pool, 'pool');
  const slice = Number(values.slice);
  const keys = Number(values.keys);
  const timeoutMs = Number(values.timeout);
  if (!Number.isInteger(slice) || slice < 0) fail('--slice must be a non-negative integer');
  if (!Number.isInteger(keys) || keys < 1) fail('--keys must be a positive integer');
  if (stand.chain !== pool.chain) fail(`stand chain "${stand.chain}" does not match pool chain "${pool.chain}"`);

  const startedAt = new Date();
  const loadAtStart = loadPerCpu();
  const stamp = startedAt.toISOString().replace(/[-:]/g, '').slice(0, 15);
  const runId = `${stand.name}-${stamp}`;
  const outDir = path.resolve(values.out ?? path.join('out', runId));
  mkdirSync(outDir, { recursive: true });

  const plan = buildPlan(CASES, pool, stand, { runId, slice, keysPerStratum: keys, timeoutMs, ...(values.only ? { only: values.only } : {}) });
  if (plan.items.length === 0) fail('the plan is empty: no case matched, or the pool has no keys for the selected cases');
  const planPath = path.join(outDir, 'plan.json');
  const rawPath = path.join(outDir, 'raw.jsonl');
  writeFileSync(planPath, JSON.stringify(plan));
  console.log(`stand-bench: run ${runId}: ${plan.items.length} request pairs, ${plan.skipped.length} cases skipped, output ${outDir}`);

  const k6 = findK6();
  const run = spawnSync(k6, ['run', '--quiet', '--out', `json=${rawPath}`, '-e', `PLAN=${planPath}`, path.join(ROOT, 'src', 'bench.ts')], {
    stdio: 'inherit',
    env: { ...process.env, NO_COLOR: '1' },
  });
  if (!existsSync(rawPath)) fail(`k6 produced no output (exit ${run.status})`);

  const { requests, debug } = await readRaw(rawPath);
  const result = buildResult(plan, CASES, requests, debug, {
    startedAt: startedAt.toISOString().slice(0, 19) + 'Z',
    durationS: (Date.now() - startedAt.getTime()) / 1000,
    tool: toolVersion(k6),
    generator: {
      host: process.env.GENERATOR_HOST || os.hostname(),
      cpus: os.cpus().length,
      load_per_cpu_start: loadAtStart,
      load_per_cpu_end: loadPerCpu(),
      mem_free_mb: Math.round(os.freemem() / 1048576),
    },
  });
  writeFileSync(path.join(outDir, 'result.json'), JSON.stringify(result, null, 1));
  const markdown = renderMarkdown(result);
  writeFileSync(path.join(outDir, 'summary.md'), markdown);
  writeFileSync(path.join(outDir, 'report.html'), renderHtml(result));
  console.log(`\n${markdown}`);
  if (run.status !== 0) fail(`k6 exited with ${run.status}; the report covers what was measured before that`);
  process.exit(result.verdict === 'failed' ? 1 : 0);
}

await main();
