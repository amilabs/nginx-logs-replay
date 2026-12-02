/**
 * k6 entry of the stand bench. Executes a resolved plan (see
 * `src/lib/bench/plan.ts`): calibration first, then every item one at a time,
 * each as a cold request immediately followed by a repeat of the same URL.
 *
 * One request at a time on purpose: no queueing and no contention, so the
 * numbers are the request's own cost. Every request emits one `bench_ms`
 * point carrying its outcome in tags; the Node reporter reads them from the
 * JSON output (`k6 run --out json=raw.jsonl`).
 */

import { SharedArray } from 'k6/data';
import exec from 'k6/execution';
import http, { type RefinedResponse, type ResponseType } from 'k6/http';
import { Trend } from 'k6/metrics';
import { sleep } from 'k6';
import { walkDebug } from './lib/debug-walker.ts';
import { evaluate } from './lib/bench/plan.ts';
import type { Plan, PlanItem } from './lib/bench/types.ts';

const PLAN_PATH = __ENV.PLAN;
if (!PLAN_PATH) throw new Error('PLAN is required: path to plan.json (run via `node src/bench-run.ts`)');

const head = new SharedArray('bench-plan-head', () => {
  const plan = JSON.parse(open(PLAN_PATH)) as Plan;
  return [{ ...plan, items: [] }];
})[0] as Plan;
const items = new SharedArray('bench-plan-items', () => (JSON.parse(open(PLAN_PATH)) as Plan).items as PlanItem[]);

const benchMs = new Trend('bench_ms', true);
const benchDebug = new Trend('bench_dbg');

/** Debug kinds worth keeping per request; memory usage and state counters are dropped. */
const DEBUG_KINDS = ['time', 'num', 'hits', 'misses'];
/** Seconds to let the stand settle after a timed-out request (its query may still run). */
const COOLDOWN_AFTER_TIMEOUT_S = 10;

export const options = {
  scenarios: {
    isolated: { executor: 'per-vu-iterations', vus: 1, iterations: Math.max(items.length, 1), maxDuration: '12h' },
  },
  setupTimeout: '10m',
  insecureSkipTLSVerify: head.insecureSkipTLSVerify === true,
  ...(head.hosts ? { hosts: head.hosts } : {}),
  // Every URL is unique: without a fixed name tag k6 would keep one time series per URL.
  systemTags: ['status', 'method', 'name', 'scenario'],
  summaryTrendStats: ['med', 'p(90)', 'max'],
};

type Response = RefinedResponse<ResponseType | undefined>;

function get(url: string, caseId: string): Response {
  return http.get(url, {
    tags: { name: caseId },
    timeout: `${head.timeoutMs}ms`,
    headers: { 'User-Agent': `stand-bench/${head.runId} ${caseId}` },
  });
}

function parse(res: Response): unknown {
  try {
    return res.json();
  } catch {
    return undefined;
  }
}

export function setup(): void {
  for (const probe of head.calibration) {
    for (let i = 0; i < probe.requests; i += 1) {
      const res = get(probe.url, `calibration.${probe.service}`);
      benchMs.add(res.timings.duration, {
        case: `calibration.${probe.service}`,
        stratum: '-',
        pass: 'calibration',
        st: String(res.status),
        ok: res.status === 200 ? '1' : '0',
      });
      if (i === 0 && res.status !== 200) {
        exec.test.abort(`stand is not ready: ${probe.service} calibration ${probe.url} answered ${res.status}`);
      }
    }
  }
}

function measure(item: PlanItem, pass: 'cold' | 'repeat'): boolean {
  const res = get(item.url, item.case);
  const json = item.expect.json ? parse(res) : undefined;
  const why = evaluate(item.expect, res.status, json, item.n);
  const tags = { case: item.case, stratum: item.stratum, pass, i: String(item.i) };
  benchMs.add(res.timings.duration, {
    ...tags,
    st: String(res.status),
    ok: why === '' ? '1' : '0',
    why,
    bytes: String(typeof res.body === 'string' ? res.body.length : 0),
  });
  const debug = typeof json === 'object' && json !== null ? (json as Record<string, unknown>).debug : undefined;
  for (const sample of walkDebug(debug)) {
    if (DEBUG_KINDS.includes(sample.kind)) benchDebug.add(sample.value, { ...tags, path: sample.path, kind: sample.kind });
  }
  return res.status !== 0;
}

export default function (): void {
  const item = items[exec.scenario.iterationInTest];
  if (!item) return;
  const answered = measure(item, 'cold') && measure(item, 'repeat');
  if (!answered) sleep(COOLDOWN_AFTER_TIMEOUT_S);
}

export function handleSummary(): Record<string, string> {
  return { stdout: `stand-bench: executed ${items.length} request pairs for run ${head.runId}\n` };
}
