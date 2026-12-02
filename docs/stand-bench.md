# Stand bench

A cache-independent performance check of one stand (api, api2, service.php together).
It does not replay a log. It runs a catalog of cases with keys sampled from the real
database and stratified by data size.

- **Case** = request type x size stratum (`src/lib/bench/cases.ts`).
- **Pool** = addresses, tokens and tx hashes from ClickHouse, grouped by size decade
  (`1e0` .. `1e9` operations) or tx class. Every run takes a slice; a new `--slice`
  means keys the stand has not been asked for, so application caches are cold.
- Every key is requested twice: **cold**, then an immediate **repeat**. The cache is
  reported, not hidden.
- Requests go **one at a time**: no queueing, the numbers are the request's own cost.
- Every response is checked for content, not only for the status.
- Backend calls per request come from the `debug` block when the stand returns one.

The tool measures one stand per run. It has no comparison mode, no history and no
baselines: put two `summary.md` / `result.json` side by side on top of it.

## Run

```bash
# 1. build the pool (SELECT-only, bounded queries; BSC at 1000 keys per stratum: ~40 s, ~4e9 rows read)
node src/pool-build.ts --stand stands/bsc-dev.json --out pools/bsc.json --per-stratum 1000

# 2. run one stand
node src/bench-run.ts --stand stands/bsc-dev.json --pool pools/bsc.json --keys 5 --slice 0
```

Options of `bench-run`: `--keys N` keys per stratum (default 5), `--slice N` which part
of the pool to use, `--only <regex>` case filter, `--out <dir>`, `--timeout <ms>`.

Output directory (`out/<stand>-<time>/`):

| File | Content |
|---|---|
| `summary.md` | verdict first, calibration, anomalies, tables; for people and AI agents |
| `report.html` | the same tables as a single page, cells tinted by cold p50; no scripts |
| `result.json` | the full model, schema `stand-bench/1`, units in the key names |
| `plan.json` | the exact requests of the run |
| `raw.jsonl` | k6 JSON output |

Exit code: 0 ok, 1 when the verdict is `failed`, 2 on a usage or tool error.

## Reading the report

- Cell `120/340→9` = cold p50 / cold p90 → repeat p50, milliseconds.
- `✗N` = N failed requests (wrong status, error body, empty listing for a key with data).
- Anomalies are invariants of a single run: failed requests, a cached case whose repeat
  is not faster, a key far slower than its stratum, a service without a debug block.
- Two runs are comparable when `pool_hash` matches; use different slices for stands that
  share a database, otherwise the second one reads a warm page cache.

## Stand file

```json
{
  "name": "bsc-dev", "chain": "bsc",
  "pool": { "clickhouse": "http://cl32.amilabs.net:8123", "db": "bsc" },
  "services": {
    "api":   { "url": "https://…", "apiKey": "${API_KEY}", "query": "debugId=bench", "calibration": "/getLastBlock" },
    "front": { "url": "https://…", "query": "debugId=bench&noJokes=please", "calibration": "/service/service.php?notes=1" }
  },
  "hosts": { "example.org": "10.0.0.1" }
}
```

`${VAR}` is taken from the environment. A missing service skips its cases.
`hosts` pins names to IPs so DNS is not part of the measurement.
`pool` is where the keys of the chain are sampled from (`pool-build --stand`).

Stands in `stands/`:

| File | What it is | Entry points | ClickHouse behind it |
|---|---|---|---|
| `eth2` | production ethplorer.io, k8s pods on ds31 | direct ports of ds31: 3542 (api), 3543 (api2), 4446 (front) | cl25 |
| `eth3` | the eth.amilabs.net stand | eth-api / eth-api2 / eth .amilabs.net | cl26 |
| `bsc-dev` | the bsc.amilabs.net stand | bsc-api / bsc-api2 / bsc .amilabs.net | cl32 |

## Two stands side by side (eth2 and eth3)

The tool does not compare; it makes two runs comparable:

- Both stand files name the same `pool` source, and the Jenkins job keeps one pool per chain,
  so both runs draw from the same pool (same `pool_hash` in the report).
- Run both with the same `SLICE`, `KEYS` and `AGENT`: the plan is then the same list of requests.
- Use a slice neither stand was asked before; the first pass on a slice is the only cold one.
- eth2 serves production: keys real users ask for are warm there, and `debugEnabled` is off,
  so its report has latency only, no backend calls.
- The entry points differ (direct HTTP port vs HTTPS ingress). The calibration line of each
  report shows what the path alone costs.

## Jenkins

Job `scripts/stand-bench` runs `Jenkinsfile.bench` (image `Dockerfile.bench`: Node runner + k6).

| Parameter | Meaning |
|---|---|
| `AGENT` | where the load comes from; keep it the same between runs you want to compare (default `jen01`) |
| `STAND` | file name in `stands/` without `.json` |
| `KEYS` | keys per stratum (default 10; 5 is a smoke, 30+ for stable percentiles) |
| `SLICE` | empty = the build number, so every build asks for keys it has not used |
| `ONLY` | regular expression over case ids |
| `REFRESH_POOL` | rebuild the key pool now; it is rebuilt anyway when older than 7 days |

The pool is cached on the agent per chain (`.stand-bench-pools/<chain>.json`), so two
stands of one chain are measured on the same pool. The build is UNSTABLE when the stand
has failed cases and FAILED when the tool itself broke. The report records the generator
host and its load; a busy generator is reported as an anomaly.

## Not built yet

Combined load mix (open-model arrival rate over the three services), ClickHouse host
metrics per case, NFT strata, a size axis by number of token balances (getAddressInfo
cost follows it, not the operations count).
