/**
 * The case catalog: every request type of api / api2 / service.php, each
 * crossed with the size strata it makes sense on. Adding a request type is
 * adding an entry here. Pure data.
 *
 * Cache notes (verified in EthplorerAPI / EthplorerCode):
 *  - Node API page cache (getAddressInfo, getAddressHistory) keys on `ts`,
 *    which no handler reads: `ts={nonce}` makes the first request a miss and
 *    the immediate repeat a hit.
 *  - service.php cache keys never include extra query params; only a fresh
 *    key (address, hash) gives a cold request.
 */

import type { CaseDef } from './types.ts';

const SMALL_TO_HUGE = ['1e0', '1e1', '1e2', '1e3', '1e4', '1e5', '1e6', '1e7', '1e8', '1e9'] as const;
/** Strata where a deep offset or a full-history aggregate is still a sane request. */
const UP_TO_1E6 = ['1e1', '1e2', '1e3', '1e4', '1e5', '1e6'] as const;
const UP_TO_1E5 = ['1e1', '1e2', '1e3', '1e4', '1e5'] as const;
const WITH_PAGES = ['1e3', '1e4', '1e5', '1e6'] as const;

/** `page` is ONE url-encoded parameter holding `k=v&k=v`. */
function page(inner: string): string {
  return `page=${inner.replace(/=/g, '%3D').replace(/&/g, '%26')}`;
}

const SVC = '/service/service.php';

const API: readonly CaseDef[] = [
  { id: 'api.getLastBlock', service: 'api', path: '/getLastBlock', cached: true, expect: { nonEmpty: '' } },
  { id: 'api.getAddressInfo', service: 'api', path: '/getAddressInfo/{k}?ts={nonce}', pool: 'address', strata: SMALL_TO_HUGE, cached: true },
  {
    id: 'api.getAddressInfo.totals',
    service: 'api',
    path: '/getAddressInfo/{k}?showETHTotals=true&showTxsCount=true&ts={nonce}',
    pool: 'address',
    strata: SMALL_TO_HUGE,
    cached: true,
  },
  {
    id: 'api.getAddressHistory.l10',
    service: 'api',
    path: '/getAddressHistory/{k}?limit=10&ts={nonce}',
    pool: 'address',
    strata: SMALL_TO_HUGE,
    cached: true,
    expect: { nonEmptyIfData: 'operations' },
  },
  {
    id: 'api.getAddressHistory.l100',
    service: 'api',
    path: '/getAddressHistory/{k}?limit=100&ts={nonce}',
    pool: 'address',
    strata: SMALL_TO_HUGE,
    cached: true,
    expect: { nonEmptyIfData: 'operations' },
  },
  { id: 'api.getAddressTransactions.l10', service: 'api', path: '/getAddressTransactions/{k}?limit=10', pool: 'address', strata: SMALL_TO_HUGE, cached: true },
  {
    id: 'api.getAddressTransactions.l100.zero',
    service: 'api',
    path: '/getAddressTransactions/{k}?limit=100&showZeroValues=true',
    pool: 'address',
    strata: SMALL_TO_HUGE,
    cached: true,
  },
  { id: 'api.getTokenInfo', service: 'api', path: '/getTokenInfo/{k}', pool: 'token', expect: { nonEmpty: 'address' } },
  {
    id: 'api.getTokenHistory.l10',
    service: 'api',
    path: '/getTokenHistory/{k}?limit=10',
    pool: 'token',
    cached: true,
    expect: { nonEmptyIfData: 'operations' },
  },
  {
    id: 'api.getTokenHistory.l100.transfer',
    service: 'api',
    path: '/getTokenHistory/{k}?limit=100&type=transfer',
    pool: 'token',
    cached: true,
    expect: { nonEmptyIfData: 'operations' },
  },
  { id: 'api.getTokenHistory.last', service: 'api', path: '/getTokenHistory?limit=10', expect: { nonEmpty: 'operations' } },
  { id: 'api.getTopTokenHolders.l10', service: 'api', path: '/getTopTokenHolders/{k}?limit=10', pool: 'token', cached: true, expect: { present: 'holders' } },
  { id: 'api.getTopTokenHolders.l100', service: 'api', path: '/getTopTokenHolders/{k}?limit=100', pool: 'token', cached: true, expect: { present: 'holders' } },
  { id: 'api.getTxInfo', service: 'api', path: '/getTxInfo/{k}', pool: 'tx', cached: true, expect: { nonEmpty: 'hash' } },
  { id: 'api.getTop.cap', service: 'api', path: '/getTop?criteria=cap&limit=50', cached: true, expect: { nonEmpty: 'tokens' } },
  { id: 'api.getTopTokens', service: 'api', path: '/getTopTokens', cached: true, expect: { nonEmpty: 'tokens' } },
  { id: 'api.getTokensNew', service: 'api', path: '/getTokensNew', cached: true },
  { id: 'api.neg.badAddress', service: 'api', path: '/getAddressInfo/0x123', expect: { status: 406 } },
  { id: 'api.neg.noKey', service: 'api', path: '/getLastBlock', noKey: true, expect: { status: 401 } },
  { id: 'api.neg.limitOverPlan', service: 'api', path: '/getTopTokenHolders/{k}?limit=100000', pool: 'token', strata: ['1e6'], expect: { status: 400 } },
];

const API2: readonly CaseDef[] = [
  { id: 'api2.getStatsData', service: 'api2', path: '/getStatsData', cached: true },
  { id: 'api2.getTop.cap', service: 'api2', path: '/getTop?criteria=cap&limit=10', cached: true, expect: { nonEmpty: 'tokens' } },
  // Recomputes the whole balance history on a miss (max_execution_time 600 in the API): keep off the whales.
  { id: 'api2.getAddressChartHistory', service: 'api2', path: '/getAddressChartHistory/{k}?showTx=all', pool: 'address', strata: UP_TO_1E5, cached: true },
  { id: 'api2.getTokenPriceHistoryGrouped', service: 'api2', path: '/getTokenPriceHistoryGrouped/{k}?period=365', pool: 'token', cached: true },
  { id: 'api2.getTokenHistoryGrouped', service: 'api2', path: '/getTokenHistoryGrouped/{k}?period=30', pool: 'token', cached: true },
  { id: 'api2.getTokenHistoryGrouped.all', service: 'api2', path: '/getTokenHistoryGrouped?period=30', cached: true },
  { id: 'api2.getTokenHistory.l15', service: 'api2', path: '/getTokenHistory/{k}?limit=15&type=transfer', pool: 'token', cached: true },
  { id: 'api2.checkAddressForWatching', service: 'api2', path: '/checkAddressForWatching/{k}', pool: 'address', strata: UP_TO_1E6, cached: true },
];

const FRONT: readonly CaseDef[] = [
  { id: 'svc.notes', service: 'front', path: `${SVC}?notes=1` },
  // The dominant prod request: address page opened on the transfers tab (full load with balances).
  {
    id: 'svc.addr.page',
    service: 'front',
    path: `${SVC}?data={k}&tabName=transfers&${page('tab=tab-transfers&pageTab=transfers')}&showTx=all&selectedType=all`,
    pool: 'address',
    strata: SMALL_TO_HUGE,
    cached: true,
    expect: { nonEmptyIfData: 'transfers', unlessPresent: 'token' },
  },
  {
    id: 'svc.addr.transfers.p2',
    service: 'front',
    path: `${SVC}?data={k}&${page('pageSize=100&transfers=2&pageTab=transfers')}&refresh=transfers&showTx=all`,
    pool: 'address',
    strata: ['1e3', '1e4', '1e5', '1e6', '1e7', '1e8', '1e9'],
    cached: true,
    expect: { nonEmptyIfData: 'transfers', unlessPresent: 'token' },
  },
  // Past offset 100000 PHP flips the sort, so the middle page is the most expensive one.
  {
    id: 'svc.addr.transfers.mid',
    service: 'front',
    path: `${SVC}?data={k}&${page('pageSize=100&transfers={mid100}&pageTab=transfers')}&refresh=transfers&showTx=all`,
    pool: 'address',
    strata: WITH_PAGES,
    cached: true,
  },
  {
    id: 'svc.addr.txonly',
    service: 'front',
    path: `${SVC}?data={k}&${page('pageSize=100&pageTab=transfers')}&refresh=transfers&showTx=all&selectedType=transactions`,
    pool: 'address',
    strata: SMALL_TO_HUGE,
    cached: true,
  },
  {
    id: 'svc.addr.erc721',
    service: 'front',
    path: `${SVC}?data={k}&${page('pageSize=100&pageTab=transfersERC721&ercType=721')}&refresh=transfersERC721`,
    pool: 'address',
    strata: ['1e2', '1e4', '1e6', '1e8'],
    cached: true,
  },
  {
    id: 'svc.addr.erc1155',
    service: 'front',
    path: `${SVC}?data={k}&${page('pageSize=100&pageTab=transfersERC1155&ercType=1155')}&refresh=transfersERC1155`,
    pool: 'address',
    strata: ['1e2', '1e4', '1e6', '1e8'],
    cached: true,
  },
  {
    id: 'svc.token.page',
    service: 'front',
    path: `${SVC}?data={k}&tabName=transfers&${page('tab=tab-transfers&pageTab=transfers')}&showTx=all&selectedType=all`,
    pool: 'token',
    cached: true,
    expect: { nonEmptyIfData: 'transfers' },
  },
  {
    id: 'svc.token.transfers.p2',
    service: 'front',
    path: `${SVC}?data={k}&${page('pageSize=100&transfers=2&pageTab=transfers')}&refresh=transfers&showTx=all`,
    pool: 'token',
    strata: ['1e3', '1e4', '1e5', '1e6', '1e7', '1e8', '1e9'],
    cached: true,
    expect: { nonEmpty: 'transfers' },
  },
  {
    id: 'svc.token.holders',
    service: 'front',
    path: `${SVC}?data={k}&${page('pageSize=100&pageTab=holders')}&refresh=holders`,
    pool: 'token',
    cached: true,
    expect: { present: 'holders' },
  },
  {
    id: 'svc.token.holders.p2',
    service: 'front',
    path: `${SVC}?data={k}&${page('pageSize=100&holders=2&pageTab=holders')}&refresh=holders`,
    pool: 'token',
    strata: ['1e4', '1e5', '1e6', '1e7', '1e8', '1e9'],
    cached: true,
  },
  {
    id: 'svc.token.issuances',
    service: 'front',
    path: `${SVC}?data={k}&${page('pageSize=100&pageTab=issuances')}&refresh=issuances`,
    pool: 'token',
    cached: true,
  },
  // No cached counter for mint/burn: a COUNT over the token's rows.
  {
    id: 'svc.token.mint',
    service: 'front',
    path: `${SVC}?data={k}&${page('pageSize=100&pageTab=transfers')}&refresh=transfers&showTx=all&selectedType=mint`,
    pool: 'token',
    cached: true,
  },
  { id: 'svc.tx', service: 'front', path: `${SVC}?data={k}`, pool: 'tx', cached: true, expect: { nonEmpty: 'tx' } },
  // Unknown hash: both Mongo tx stores miss, then the node RPC is asked; never cached.
  { id: 'svc.tx.unknown', service: 'front', path: `${SVC}?data={k}`, gen: 'hash' },
  { id: 'svc.search.text', service: 'front', path: `${SVC}?search=usdt&page=1&pageSize=10`, cached: true },
  { id: 'svc.search.address', service: 'front', path: `${SVC}?search={k}`, pool: 'token', strata: ['1e6', '1e8'] },
  { id: 'html.address', service: 'front', path: '/address/{k}', pool: 'address', strata: ['1e1', '1e3', '1e5', '1e7'], expect: { json: false } },
  { id: 'html.tx', service: 'front', path: '/tx/{k}', pool: 'tx', expect: { json: false } },
];

export const CASES: readonly CaseDef[] = [...API, ...API2, ...FRONT];
