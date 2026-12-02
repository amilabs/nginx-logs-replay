/**
 * Renders the result model as a single-file HTML report: no scripts, no
 * external resources (the Jenkins CSP allows inline styles only). The tables
 * are the same as in `summary.md`; cells are tinted by cold p50 on a log
 * scale so slow strata stand out.
 * Pure: no k6 or Node imports.
 */

import type { CaseResult, Result, StratumResult } from './report.ts';

function esc(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function ms(value: number): string {
  if (value >= 10000) return `${Math.round(value / 1000)} s`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)} s`;
  return `${Math.round(value)}`;
}

/** 0 at 10 ms and below, 1 at 10 s and above, logarithmic in between. */
export function heat(p50Ms: number): number {
  const position = (Math.log10(Math.max(p50Ms, 1)) - 1) / 3;
  return Math.min(1, Math.max(0, position));
}

function stratumOrder(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return a.localeCompare(b);
}

function cell(stratum: StratumResult | undefined): string {
  if (!stratum) return '<td class="none"></td>';
  const failed = stratum.failed > 0 ? `<span class="fail">✗${stratum.failed}</span>` : '';
  if (!stratum.cold) return `<td class="bad">${failed || '-'}</td>`;
  const alpha = (heat(stratum.cold.p50_ms) * 0.55).toFixed(2);
  const repeat = stratum.repeat ? `<span class="rep">→ ${ms(stratum.repeat.p50_ms)}</span>` : '';
  const title = `cold p50 ${stratum.cold.p50_ms} ms, p90 ${stratum.cold.p90_ms} ms, max ${stratum.cold.max_ms} ms; ${stratum.keys} keys${
    stratum.slowest ? `; slowest ${stratum.slowest.key}` : ''
  }`;
  return `<td style="background:rgba(214,96,36,${alpha})" title="${esc(title)}"><b>${ms(stratum.cold.p50_ms)}</b><span class="p90">/${ms(stratum.cold.p90_ms)}</span>${repeat}${failed}</td>`;
}

function range(values: readonly number[]): string {
  if (values.length === 0) return '';
  const min = Math.min(...values);
  const max = Math.max(...values);
  return min === max ? String(min) : `${min}–${max}`;
}

function callsCell(entry: CaseResult, component: string): string {
  const pick = (pass: 'cold' | 'repeat'): number[] =>
    entry.strata.map((s) => s.components[component]?.[pass].calls_per_req).filter((v): v is number => typeof v === 'number');
  const cold = range(pick('cold'));
  const repeat = range(pick('repeat'));
  if (cold === '' && repeat === '') return '';
  return `${cold || '0'} → ${repeat || '0'}`;
}

function latencyTable(title: string, entries: readonly CaseResult[]): string {
  const strata = [...new Set(entries.flatMap((entry) => entry.strata.map((s) => s.stratum)))].sort(stratumOrder);
  const head = strata.map((name) => `<th>${esc(name === '-' ? 'no key' : name)}</th>`).join('');
  const rows = entries
    .map((entry) => `<tr><th class="case">${esc(entry.id)}</th>${strata.map((name) => cell(entry.strata.find((s) => s.stratum === name))).join('')}</tr>`)
    .join('\n');
  return `<h3>${esc(title)}</h3>\n<div class="scroll"><table><thead><tr><th class="case">case</th>${head}</tr></thead><tbody>\n${rows}\n</tbody></table></div>`;
}

function workTable(service: string, entries: readonly CaseResult[]): string {
  const components = [...new Set(entries.flatMap((entry) => entry.strata.flatMap((s) => Object.keys(s.components))))]
    .filter((component) => entries.some((entry) => callsCell(entry, component) !== ''))
    .sort();
  if (components.length === 0) return '';
  const rows = entries
    .map((entry) => `<tr><th class="case">${esc(entry.id)}</th>${components.map((c) => `<td class="num">${esc(callsCell(entry, c))}</td>`).join('')}</tr>`)
    .join('\n');
  return (
    `<h3>${esc(service)}: backend calls per request, cold → repeat</h3>\n` +
    `<p class="note">From the debug block. A range means the count depends on the key size.</p>\n` +
    `<div class="scroll"><table><thead><tr><th class="case">case</th>${components.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>\n${rows}\n</tbody></table></div>`
  );
}

const STYLE = `
:root{--bg:#f6f7f8;--card:#fff;--ink:#1b2228;--muted:#5d6973;--line:#d9dee3;--ok:#1f7a3d;--warn:#a15c00;--bad:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#12171b;--card:#1a2126;--ink:#e4e9ec;--muted:#98a4ad;--line:#2e3840;--ok:#6fcf8c;--warn:#e2a94f;--bad:#f08a80}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1280px;margin:0 auto;padding:24px 16px 64px}
h1{font-size:22px;margin:0 0 6px}h2{font-size:17px;margin:28px 0 8px}h3{font-size:14px;margin:20px 0 6px}
.meta,.note{color:var(--muted);font-size:13px;margin:2px 0}
.verdict{display:inline-block;padding:2px 10px;border-radius:999px;font-weight:600;border:1px solid currentColor}
.v-ok{color:var(--ok)}.v-anomalies{color:var(--warn)}.v-failed{color:var(--bad)}
.scroll{overflow-x:auto;background:var(--card);border:1px solid var(--line);border-radius:6px}
table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums;font-size:13px}
th,td{padding:5px 9px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}
tr:last-child td,tr:last-child th{border-bottom:0}
thead th{color:var(--muted);font-weight:600}th.case{text-align:left;font-weight:500;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px}
td.none{background:transparent}td.bad{background:rgba(179,38,30,.18)}td.num{color:var(--ink)}
.p90{color:var(--muted)}.rep{color:var(--muted);margin-left:6px}.fail{color:var(--bad);font-weight:700;margin-left:6px}
ul.anomalies{margin:0;padding-left:18px}ul.anomalies li{margin:3px 0}
.sev-error{color:var(--bad);font-weight:600}.sev-warning{color:var(--warn);font-weight:600}
code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px}
`;

export function renderHtml(result: Result): string {
  const { run } = result;
  const errors = result.anomalies.filter((a) => a.severity === 'error');
  const warnings = result.anomalies.filter((a) => a.severity === 'warning');
  const verdictText = result.verdict === 'ok' ? 'OK' : result.verdict === 'failed' ? `FAILED: ${errors.length} errors, ${warnings.length} warnings` : `OK with ${warnings.length} warnings`;
  const parts: string[] = [];
  parts.push(`<h1>stand-bench ${esc(run.stand)} <span class="verdict v-${result.verdict}">${esc(verdictText)}</span></h1>`);
  parts.push(
    `<p class="meta">${esc(run.started_at)} · run ${esc(run.id)} · chain ${esc(run.chain)} · ${run.request_pairs} request pairs, ${run.requests_failed} requests failed · ${run.duration_s} s</p>`,
    `<p class="meta">pool ${esc(run.pool_hash)} built ${esc(run.pool_built_at)} · slice ${run.pool_slice} · ${run.keys_per_stratum} keys per stratum · tool ${esc(run.tool.commit ?? '')} · ${esc(run.tool.k6 ?? '')}</p>`,
  );
  if (run.generator) {
    const g = run.generator;
    parts.push(`<p class="meta">generator ${esc(g.host)} · ${g.cpus} CPUs · load per CPU ${g.load_per_cpu_start} → ${g.load_per_cpu_end} · ${g.mem_free_mb} MB free</p>`);
  }

  parts.push('<h2>Calibration: generator to stand, ms</h2>');
  const calibrationRows = result.calibration
    .map(
      (c) =>
        `<tr><th class="case">${esc(c.service)}</th><td>${c.latency ? ms(c.latency.p50_ms) : '-'}</td><td>${c.latency ? ms(c.latency.p90_ms) : '-'}</td><td>${
          c.latency ? ms(c.latency.max_ms) : '-'
        }</td><td>${c.requests}</td><td>${c.failed}</td><td>${result.services[c.service]?.debug_block ? 'yes' : 'no'}</td></tr>`,
    )
    .join('\n');
  parts.push(
    `<div class="scroll"><table><thead><tr><th class="case">service</th><th>p50</th><th>p90</th><th>max</th><th>requests</th><th>failed</th><th>debug block</th></tr></thead><tbody>\n${calibrationRows}\n</tbody></table></div>`,
  );

  parts.push('<h2>Anomalies</h2>');
  if (result.anomalies.length === 0) parts.push('<p class="note">none</p>');
  else {
    const groups = new Map<string, { first: (typeof result.anomalies)[number]; strata: string[] }>();
    for (const a of [...errors, ...warnings]) {
      const id = `${a.severity}|${a.kind}|${a.case}`;
      const group = groups.get(id);
      if (group) group.strata.push(a.stratum);
      else groups.set(id, { first: a, strata: [a.stratum] });
    }
    const items = [...groups.values()].map(({ first, strata }) => {
      const where = strata.length === 1 && strata[0] === '-' ? '' : ` [${strata.join(', ')}]`;
      return `<li><span class="sev-${first.severity}">${first.severity === 'error' ? 'ERROR' : 'warn'}</span> ${esc(first.kind)} <code>${esc(first.case)}</code>${esc(where)}: ${esc(first.text)}</li>`;
    });
    parts.push(`<ul class="anomalies">\n${items.join('\n')}\n</ul>`);
  }

  parts.push(
    '<h2>Isolated requests</h2>',
    '<p class="note">Cell: <b>cold p50</b>/cold p90 → repeat p50, milliseconds. One request at a time, every key requested twice. The tint follows cold p50 (10 ms to 10 s, log scale); hover a cell for max and the slowest key.</p>',
  );
  for (const service of [...new Set(result.cases.map((c) => c.service))]) {
    const ofService = result.cases.filter((c) => c.service === service);
    for (const pool of [...new Set(ofService.map((c) => c.pool))]) {
      const entries = ofService.filter((c) => c.pool === pool);
      const pooled = pool !== null && entries.some((entry) => entry.strata.length > 1 || entry.strata[0]?.stratum !== '-');
      parts.push(latencyTable(pooled ? `${service}: by ${pool} size or class` : `${service}: no key`, entries));
    }
    parts.push(workTable(service, ofService));
  }

  return `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>stand-bench ${esc(
    run.stand,
  )} ${esc(run.started_at)}</title><style>${STYLE}</style></head>\n<body><main>\n${parts.filter((p) => p !== '').join('\n')}\n</main></body></html>\n`;
}
