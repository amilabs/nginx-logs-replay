/**
 * Shared types of the stand bench: the key pool, the stand description,
 * the case catalog and the resolved run plan. Pure: no k6 or Node imports.
 */

export type ServiceName = 'api' | 'api2' | 'front';

/** One key sampled from the real database. */
export interface PoolEntry {
  /** The key as it goes into the URL (`0x…` address, token contract or tx hash). */
  readonly k: string;
  /** Size of the data behind the key (operations of an address, transfers of a token). */
  readonly n?: number;
  /** True when `n` is an estimate from the primary index, not an exact count. */
  readonly est?: boolean;
}

/** `pools[poolName][stratum]` -> keys. Strata are size decades (`1e3`) or classes (`erc20_big`). */
export type Pools = Readonly<Record<string, Readonly<Record<string, readonly PoolEntry[]>>>>;

export interface PoolFile {
  readonly version: 1;
  readonly chain: string;
  readonly source: string;
  readonly builtAt: string;
  readonly seed: string;
  /** Short content hash: two runs are comparable only on the same pool hash. */
  readonly hash: string;
  readonly pools: Pools;
}

export interface StandService {
  /** Base URL without a trailing slash, e.g. `https://bsc-api.amilabs.net`. */
  readonly url: string;
  /** Query string appended to every request (`debugId=bench&noJokes=please`). */
  readonly query?: string;
  /** API key sent as `apiKey=` (api / api2 only). */
  readonly apiKey?: string;
  /** Cheap request used to measure the generator-to-stand baseline. */
  readonly calibration: string;
}

/** Where the keys of this stand's chain are sampled from. */
export interface StandPoolSource {
  /** ClickHouse HTTP endpoint, e.g. `http://cl32.amilabs.net:8123`. */
  readonly clickhouse: string;
  readonly db: string;
}

export interface Stand {
  readonly name: string;
  readonly chain: string;
  readonly pool?: StandPoolSource;
  readonly services: Readonly<Partial<Record<ServiceName, StandService>>>;
  /** k6 `hosts` override: pins hostnames to IPs so DNS is out of the measurement. */
  readonly hosts?: Readonly<Record<string, string>>;
  readonly insecureSkipTLSVerify?: boolean;
}

/** What a correct answer looks like; evaluated on every response. */
export interface Expect {
  /** Expected HTTP status; 200 when omitted. */
  readonly status?: number;
  /** Body must parse as JSON (default true for api/api2/front JSON cases). */
  readonly json?: boolean;
  /** Dotted path that must hold a non-empty array or object. */
  readonly nonEmpty?: string;
  /** Like `nonEmpty`, but only enforced when the pool says the key has data (`n > 0`). */
  readonly nonEmptyIfData?: string;
  /** Skips `nonEmptyIfData` when this path is non-empty (an address that is itself a token shows the token's own transfers). */
  readonly unlessPresent?: string;
  /** Dotted path that must exist, even if empty (a token may really have no holders). */
  readonly present?: string;
}

export interface CaseDef {
  readonly id: string;
  readonly service: ServiceName;
  /**
   * Path and query relative to the service URL. Placeholders:
   * `{k}` key, `{nonce}` unique integer per request pair, `{mid100}` middle page for pageSize 100.
   */
  readonly path: string;
  /** Pool to draw keys from; omitted for parameterless cases. */
  readonly pool?: string;
  /** Strata to run; all strata of the pool when omitted. */
  readonly strata?: readonly string[];
  /** `hash`: a random never-seen 64-hex key is generated instead of a pool key. */
  readonly gen?: 'hash';
  /** True when an immediate repeat of the same URL must be served from a cache. */
  readonly cached?: boolean;
  /** Do not append the stand's apiKey (negative cases). */
  readonly noKey?: boolean;
  readonly expect?: Expect;
}

/** One resolved request pair (cold + repeat) of the run plan. */
export interface PlanItem {
  readonly i: number;
  readonly case: string;
  readonly service: ServiceName;
  readonly stratum: string;
  readonly key: string;
  readonly n?: number;
  readonly url: string;
  readonly expect: Expect;
}

export interface PlanCalibration {
  readonly service: ServiceName;
  readonly url: string;
  readonly requests: number;
}

export interface Plan {
  readonly runId: string;
  readonly stand: string;
  readonly chain: string;
  readonly pool: { readonly hash: string; readonly builtAt: string; readonly slice: number };
  readonly keysPerStratum: number;
  readonly timeoutMs: number;
  readonly hosts?: Readonly<Record<string, string>>;
  readonly insecureSkipTLSVerify?: boolean;
  readonly calibration: readonly PlanCalibration[];
  readonly items: readonly PlanItem[];
  /** Cases dropped while planning, with the reason (no service on the stand, empty stratum). */
  readonly skipped: readonly { readonly case: string; readonly reason: string }[];
}
