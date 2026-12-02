/**
 * Renders the result model as `summary.md`: verdict first, then validity,
 * anomalies and one table per (service, pool). Written for an AI agent or a
 * chat message: plain Markdown, no HTML, stable column meaning.
 * Pure: no k6 or Node imports.
 */

import type { CaseResult, Latency, Result, StratumResult } from './report.ts';

function ms(value: number): string {
  if (value >= 10000) return `${Math.round(value / 1000)}s`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}s`;
  return String(Math.round(value));
}

function lat(value: Latency | null): string {
  return value ? `${ms(value.p50_ms)}/${ms(value.p90_ms)}` : '-';
}

/** `cold p50/p90 → repeat p50`, with `✗N` when requests failed. */
function cell(stratum: StratumResult | undefined): string {
  if (!stratum) return '';
  const fail = stratum.failed > 0 ? ` ✗${stratum.failed}` : '';
  if (!stratum.cold) return `-${fail}`;
  const repeat = stratum.repeat ? `→${ms(stratum.repeat.p50_ms)}` : '';
  return `${lat(stratum.cold)}${repeat}${fail}`;
}

/** Strata sort: size decades numerically, class names alphabetically. */
function stratumOrder(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return a.localeCompare(b);
}

function range(values: readonly number[]): string {
  if (values.length === 0) return '';
  const min = Math.min(...values);
  const max = Math.max(...values);
  return min === max ? String(min) : `${min}–${max}`;
}

/** Calls per request of a component across the strata, `cold→repeat`: `1→0` or `1–4.2→0`. */
function callsCell(entry: CaseResult, component: string): string {
  const pick = (pass: 'cold' | 'repeat'): number[] =>
    entry.strata.map((s) => s.components[component]?.[pass].calls_per_req).filter((v): v is number => typeof v === 'number');
  const cold = range(pick('cold'));
  const repeat = range(pick('repeat'));
  if (cold === '' && repeat === '') return '';
  return `${cold || '0'}→${repeat || '0'}`;
}

/** Backend calls per request from the debug block: the part of the result that does not depend on timing noise. */
function workTable(service: string, entries: readonly CaseResult[]): string[] {
  const components = [...new Set(entries.flatMap((entry) => entry.strata.flatMap((s) => Object.keys(s.components))))]
    .filter((component) => entries.some((entry) => callsCell(entry, component) !== ''))
    .sort();
  if (components.length === 0) return [];
  const rows = entries.map((entry) => [entry.id, ...components.map((component) => callsCell(entry, component))]);
  return [
    `### ${service}, backend calls per request (cold→repeat)`,
    '',
    'From the debug block; a range means the count depends on the key size. Empty = the component was not called.',
    '',
    ...table(['case', ...components], rows),
    '',
  ];
}

function table(header: readonly string[], rows: readonly (readonly string[])[]): string[] {
  return [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`, ...rows.map((row) => `| ${row.join(' | ')} |`)];
}

function poolTable(title: string, entries: readonly CaseResult[]): string[] {
  const strata = [...new Set(entries.flatMap((entry) => entry.strata.map((s) => s.stratum)))].sort(stratumOrder);
  const header = ['case', ...strata];
  const rows = entries.map((entry) => [entry.id, ...strata.map((name) => cell(entry.strata.find((s) => s.stratum === name)))]);
  return [`### ${title}`, '', ...table(header, rows), ''];
}

function plainTable(title: string, entries: readonly CaseResult[]): string[] {
  const rows = entries.map((entry) => {
    const s = entry.strata[0];
    return [
      entry.id,
      s?.cold ? ms(s.cold.p50_ms) : '-',
      s?.cold ? ms(s.cold.p90_ms) : '-',
      s?.cold ? ms(s.cold.max_ms) : '-',
      s?.repeat ? ms(s.repeat.p50_ms) : '-',
      String(s?.keys ?? 0),
      String(s?.failed ?? 0),
    ];
  });
  return [`### ${title}`, '', ...table(['case', 'cold p50', 'cold p90', 'cold max', 'repeat p50', 'keys', 'failed'], rows), ''];
}

export function renderMarkdown(result: Result): string {
  const { run } = result;
  const errors = result.anomalies.filter((a) => a.severity === 'error');
  const warnings = result.anomalies.filter((a) => a.severity === 'warning');
  const verdict =
    result.verdict === 'ok' ? 'OK' : result.verdict === 'failed' ? `FAILED, ${errors.length} errors, ${warnings.length} warnings` : `OK with ${warnings.length} warnings`;
  const lines: string[] = [];
  lines.push(`# stand-bench ${run.stand} @ ${run.started_at} — ${verdict}`, '');
  lines.push(
    `run ${run.id} | chain ${run.chain} | ${run.request_pairs} request pairs, ${run.requests_failed} requests failed | ${run.duration_s} s`,
    `pool ${run.pool_hash} (built ${run.pool_built_at}), slice ${run.pool_slice}, ${run.keys_per_stratum} keys per stratum`,
  );
  if (run.generator) {
    const g = run.generator;
    lines.push(`generator ${g.host}: ${g.cpus} CPUs, load per CPU ${g.load_per_cpu_start} → ${g.load_per_cpu_end}, ${g.mem_free_mb} MB free`);
  }
  lines.push('');

  lines.push('## Calibration (generator to stand, ms)', '');
  lines.push(
    ...table(
      ['service', 'p50', 'p90', 'max', 'requests', 'failed', 'debug block'],
      result.calibration.map((c) => [
        c.service,
        c.latency ? ms(c.latency.p50_ms) : '-',
        c.latency ? ms(c.latency.p90_ms) : '-',
        c.latency ? ms(c.latency.max_ms) : '-',
        String(c.requests),
        String(c.failed),
        result.services[c.service]?.debug_block ? 'yes' : 'no',
      ]),
    ),
    '',
  );

  lines.push('## Anomalies', '');
  if (result.anomalies.length === 0) lines.push('none', '');
  else {
    const groups = new Map<string, { first: (typeof result.anomalies)[number]; strata: string[] }>();
    for (const a of [...errors, ...warnings]) {
      const id = `${a.severity}|${a.kind}|${a.case}`;
      const group = groups.get(id);
      if (group) group.strata.push(a.stratum);
      else groups.set(id, { first: a, strata: [a.stratum] });
    }
    for (const { first, strata } of groups.values()) {
      const where = strata.length === 1 && strata[0] === '-' ? first.case : `${first.case} [${strata.join(', ')}]`;
      const more = strata.length > 1 ? ' (first stratum shown)' : '';
      lines.push(`- ${first.severity === 'error' ? 'ERROR' : 'warn'} ${first.kind} ${where}: ${first.text}${more}`);
    }
    lines.push('');
  }

  lines.push('## Isolated requests', '', 'Cell: cold p50/p90 → repeat p50, in ms (s = seconds); ✗N = N failed requests. One request at a time.', '');
  const services = [...new Set(result.cases.map((c) => c.service))];
  for (const service of services) {
    const ofService = result.cases.filter((c) => c.service === service);
    const pools = [...new Set(ofService.map((c) => c.pool))];
    for (const pool of pools) {
      const entries = ofService.filter((c) => c.pool === pool);
      const pooled = pool !== null && entries.some((entry) => entry.strata.length > 1 || entry.strata[0]?.stratum !== '-');
      if (pooled) lines.push(...poolTable(`${service}, by ${pool} size or class`, entries));
      else lines.push(...plainTable(`${service}, no key`, entries));
    }
    lines.push(...workTable(service, ofService));
  }

  const failedCases = result.cases.filter((c) => c.strata.some((s) => s.failed > 0));
  if (failedCases.length > 0) {
    lines.push('## Failed requests (one example per case)', '');
    for (const c of failedCases) {
      const failed = c.strata.reduce((sum, s) => sum + s.failed, 0);
      const strata = c.strata.filter((s) => s.failed > 0);
      const example = strata[0]?.failures[0];
      if (!example) continue;
      lines.push(
        `- ${c.id}: ${failed} failed in ${strata.length} of ${c.strata.length} strata; e.g. [${strata[0]?.stratum}] ${example.pass} key=${example.key || '-'} status=${example.status}: ${example.why}`,
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}
