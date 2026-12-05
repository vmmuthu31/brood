import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MappingError, mirrorFetcher, paramsFor, ParamError, SOURCE_IDS, SourceError, type SourceId, takesParams,
} from '../src/sources/fetcher.ts';

vi.stubGlobal('fetch', () => {
  throw new Error('live network in a test');
});
afterEach(() => vi.restoreAllMocks());

const BASE = 'https://testnet.mirrornode.hedera.com';
const RPC = 'https://testnet.hashio.io/api';
const PROXY = '0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a';
const AS_OF = '1796178739.000000000';
const BAD_AS_OF = [
  '1.2', '../x', '1700000000.000000000&limit=1000', '1700000000.00000000', '1700000000.0000000000',
  '12345678901.000000000', '.000000000', '1700000000.000000000\n', ' 1700000000.000000000', '1700000000,000000000',
  '1700000000.00000000a', '', '-1.000000000', '%31700000000.000000000',
];

const jsonResponse = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const spy = (res: () => Response = () => jsonResponse({ ok: 1 })) => vi.fn<typeof fetch>(async () => res());

const word = (n: bigint) => (n < 0n ? n + (1n << 256n) : n).toString(16).padStart(64, '0');
const roundData = (answer: bigint, updatedAt: bigint, extra: bigint[] = []) =>
  `0x${[1n, answer, updatedAt - 5n, updatedAt, 1n, ...extra].map(word).join('')}`;
const rpcOk = (result: unknown) => jsonResponse({ jsonrpc: '2.0', id: 1, result });

describe('asOf on the mirror sources', () => {
  it('appears in the URL only in the documented forms', async () => {
    const f = spy();
    const source = mirrorFetcher(f);
    await source('mirror.account', { account: '0.0.2', asOf: AS_OF });
    await source('mirror.transactions', { account: '0.0.2', asOf: AS_OF });
    await source('mirror.exchangerate', { asOf: AS_OF });
    expect(f.mock.calls.map((c) => String(c[0]))).toEqual([
      `${BASE}/api/v1/accounts/0.0.2?timestamp=lte:${AS_OF}`,
      `${BASE}/api/v1/transactions?account.id=0.0.2&limit=10&timestamp=lte:${AS_OF}`,
      `${BASE}/api/v1/network/exchangerate?timestamp=${AS_OF}`,
    ]);
  });

  it('is optional: without it the URLs are unchanged', async () => {
    const f = spy();
    await mirrorFetcher(f)('mirror.exchangerate', {});
    expect(String(f.mock.calls[0]![0])).toBe(`${BASE}/api/v1/network/exchangerate`);
  });

  it('never accepts other text', async () => {
    const f = spy();
    const source = mirrorFetcher(f);
    for (const asOf of BAD_AS_OF) {
      await expect(source('mirror.account', { account: '0.0.2', asOf })).rejects.toThrow(ParamError);
      await expect(source('mirror.transactions', { account: '0.0.2', asOf })).rejects.toThrow(ParamError);
      await expect(source('mirror.exchangerate', { asOf })).rejects.toThrow(ParamError);
    }
    await expect(source('mirror.account', { account: '0.0.2', asOf: 5 as unknown as string })).rejects.toThrow(ParamError);
    await expect(source('mirror.account', { account: '0.0.2', asOf: [AS_OF] as unknown as string })).rejects.toThrow(ParamError);
    expect(f).not.toHaveBeenCalled();
  });

  it('still needs the account where the source declares it', async () => {
    const f = spy();
    await expect(mirrorFetcher(f)('mirror.account', { asOf: AS_OF })).rejects.toThrow(ParamError);
    await expect(mirrorFetcher(f)('mirror.exchangerate', { asOf: AS_OF, account: '0.0.2' })).rejects.toThrow(ParamError);
    expect(f).not.toHaveBeenCalled();
  });
});

describe('oracle.hbar_usd', () => {
  const NOW_MS = 1_796_000_000_000;
  const fresh = (answer = 5274136n, age = 60) => rpcOk(roundData(answer, BigInt(NOW_MS / 1000 - age)));
  const oracle = (f: typeof fetch, now = NOW_MS) => mirrorFetcher(f, () => now)('oracle.hbar_usd', {});

  it('is a listed source', () => {
    expect(SOURCE_IDS).toContain('oracle.hbar_usd');
  });

  it('posts one fixed eth_call to the fixed proxy and host, without redirects', async () => {
    const f = spy(() => fresh());
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await oracle(f);
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0]!;
    expect(String(url)).toBe(RPC);
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('error');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(timeout).toHaveBeenCalledWith(5000);
    expect(JSON.parse(String(init?.body))).toEqual({
      jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: PROXY, data: '0xfeaf968c' }, 'latest'],
    });
  });

  it('decodes the answer into price_usd with 8 decimals', async () => {
    expect(await oracle(spy(() => fresh(5274136n, 60)))).toEqual({
      price_usd: 0.05274136, updated_at: NOW_MS / 1000 - 60, stale: false,
    });
  });

  it('marks the answer stale when older than 3600 s, by the clock', async () => {
    const updated = NOW_MS / 1000 - 3600;
    const f = spy(() => rpcOk(roundData(5274136n, BigInt(updated))));
    expect((await oracle(f, NOW_MS) as { stale: boolean }).stale).toBe(false); // exactly 3600 s
    expect((await oracle(f, NOW_MS + 1000) as { stale: boolean }).stale).toBe(true);
  });

  it('rejects every param, account and asOf included, and fetches nothing', async () => {
    const f = spy(() => fresh());
    const source = mirrorFetcher(f);
    const all: Record<string, string>[] = [{ account: '0.0.2' }, { asOf: AS_OF }, { account: '0.0.2', asOf: AS_OF }, { x: '1' }];
    for (const params of all) {
      await expect(source('oracle.hbar_usd', params)).rejects.toThrow(ParamError);
    }
    expect(f).not.toHaveBeenCalled();
  });

  it('reports a non-hex or malformed result as SourceError', async () => {
    const good = roundData(5274136n, 1_795_999_000n);
    const results: unknown[] = [
      'not hex', '0x', '0xzz', '', null, 5, {}, undefined,
      good.slice(0, -2), // short
      `${good}00`, // long
      good.replace('0x', ''), // no prefix
      `0X${good.slice(2)}`,
      roundData(5274136n, 1_795_999_000n, [1n]), // 6 words
    ];
    for (const result of results) {
      await expect(oracle(spy(() => rpcOk(result)))).rejects.toThrow(SourceError);
    }
  });

  it('rejects a zero or negative answer', async () => {
    for (const answer of [0n, -1n, -5274136n, -(1n << 255n)]) {
      await expect(oracle(spy(() => rpcOk(roundData(answer, 1_795_999_000n))))).rejects.toThrow(SourceError);
    }
  });

  const rawRound = (w: bigint[]) => `0x${w.map(word).join('')}`;
  const UPD = BigInt(NOW_MS / 1000 - 60);

  it('rejects an answer too large to be a precise number', async () => {
    for (const answer of [1n << 60n, BigInt(Number.MAX_SAFE_INTEGER) + 1n, (1n << 255n) - 1n]) {
      await expect(oracle(spy(() => rpcOk(roundData(answer, UPD))))).rejects.toThrow(SourceError);
    }
    const max = BigInt(Number.MAX_SAFE_INTEGER);
    expect(await oracle(spy(() => rpcOk(roundData(max, UPD))))).toMatchObject({ price_usd: Number(max) / 1e8 });
  });

  it('rejects a round that never happened or was not answered in its own round', async () => {
    const bad = [
      [1n, 5274136n, UPD, 0n, 1n], // updatedAt 0
      [0n, 5274136n, UPD, UPD, 0n], // roundId 0
      [2n, 5274136n, UPD, UPD, 1n], // answeredInRound < roundId
    ];
    for (const w of bad) await expect(oracle(spy(() => rpcOk(rawRound(w))))).rejects.toThrow(SourceError);
    expect(await oracle(spy(() => rpcOk(rawRound([1n, 5274136n, UPD, UPD, 2n])))))
      .toMatchObject({ price_usd: 0.05274136 });
  });

  it('rejects an updatedAt more than 60 s ahead of the clock', async () => {
    const ahead = (s: number) => spy(() => rpcOk(roundData(5274136n, BigInt(NOW_MS / 1000 + s))));
    await expect(oracle(ahead(61))).rejects.toThrow(SourceError);
    expect(await oracle(ahead(60))).toMatchObject({ stale: false });
  });

  it('decodes uppercase hex after the lowercase 0x prefix', async () => {
    const result = `0x${roundData(5274136n, UPD).slice(2).toUpperCase()}`;
    expect(await oracle(spy(() => rpcOk(result)))).toMatchObject({ price_usd: 0.05274136 });
  });

  it('rejects an updatedAt too large for a number', async () => {
    await expect(oracle(spy(() => rpcOk(roundData(5274136n, 1n << 60n))))).rejects.toThrow(SourceError);
  });

  it('reports an RPC error, a bad envelope, a bad status, an oversized body and a failed request as SourceError', async () => {
    const responses: (() => Response)[] = [
      () => jsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'execution reverted' } }),
      () => jsonResponse({ jsonrpc: '2.0', id: 1, error: { code: 1 }, result: roundData(5274136n, 1_795_999_000n) }),
      () => jsonResponse({ jsonrpc: '2.0', id: 1 }),
      () => jsonResponse([]),
      () => jsonResponse('0x'),
      () => jsonResponse(null),
      () => jsonResponse({}, 500),
      () => new Response(null, { status: 302, headers: { location: 'http://evil' } }),
      () => new Response('<html>'),
      () => new Response(JSON.stringify({ result: 'x'.repeat(1_100_000) })),
      () => {
        throw new DOMException('timed out', 'TimeoutError');
      },
    ];
    for (const res of responses) await expect(oracle(spy(res))).rejects.toThrow(SourceError);
  });
});

describe('takesParams', () => {
  it('understands asOf and the oracle', () => {
    expect(takesParams('mirror.account', { account: '0.0.2' })).toBe(true);
    expect(takesParams('mirror.account', { account: '0.0.2', asOf: AS_OF })).toBe(true);
    expect(takesParams('mirror.exchangerate', { asOf: AS_OF })).toBe(true);
    expect(takesParams('mirror.exchangerate', {})).toBe(true);
    expect(takesParams('mirror.account', { asOf: AS_OF })).toBe(false);
    expect(takesParams('mirror.account', { account: '0.0.2', asOf: '1.2' })).toBe(false);
    expect(takesParams('oracle.hbar_usd', {})).toBe(true);
    expect(takesParams('oracle.hbar_usd', { asOf: AS_OF })).toBe(false);
    expect(takesParams('oracle.hbar_usd', { account: '0.0.2' })).toBe(false);
  });
});

describe('paramsFor', () => {
  it('gives each source only the params it declares', () => {
    const c = { account: '0.0.2' };
    expect(paramsFor('mirror.account', c)).toEqual({ account: '0.0.2' });
    expect(paramsFor('mirror.transactions', c)).toEqual({ account: '0.0.2' });
    expect(paramsFor('mirror.exchangerate', c)).toEqual({});
    expect(paramsFor('oracle.hbar_usd', c)).toEqual({});
  });

  it('gives asOf only to sources that accept it, never to the oracle', () => {
    const c = { account: '0.0.2' };
    expect(paramsFor('mirror.account', c, AS_OF)).toEqual({ account: '0.0.2', asOf: AS_OF });
    expect(paramsFor('mirror.transactions', c, AS_OF)).toEqual({ account: '0.0.2', asOf: AS_OF });
    expect(paramsFor('mirror.exchangerate', c, AS_OF)).toEqual({ asOf: AS_OF });
    expect(paramsFor('oracle.hbar_usd', c, AS_OF)).toEqual({});
    expect(paramsFor('mirror.exchangerate', {}, AS_OF)).toEqual({ asOf: AS_OF });
  });

  it('never needs asOf inside the case params', () => {
    for (const id of SOURCE_IDS) expect(() => paramsFor(id, { account: '0.0.2' })).not.toThrow();
  });

  it('gives a result that every source takes', () => {
    for (const id of SOURCE_IDS) {
      expect(takesParams(id, paramsFor(id, { account: '0.0.2' }, AS_OF))).toBe(true);
      expect(takesParams(id, paramsFor(id, { account: '0.0.2' }))).toBe(true);
    }
  });

  it('refuses a missing needed param', () => {
    for (const id of ['mirror.account', 'mirror.transactions'] as const) {
      expect(() => paramsFor(id, {})).toThrow(ParamError);
      expect(() => paramsFor(id, {}, AS_OF)).toThrow(ParamError);
      expect(() => paramsFor(id, { other: '0.0.2' })).toThrow(ParamError);
      expect(() => paramsFor(id, Object.create({ account: '0.0.2' }) as Record<string, string>)).toThrow(ParamError);
      expect(() => paramsFor(id, { account: 7 as unknown as string })).toThrow(ParamError);
    }
    expect(() => paramsFor('mirror.exchangerate', {})).not.toThrow();
    expect(() => paramsFor('oracle.hbar_usd', {})).not.toThrow();
  });

  it('refuses a case that carries asOf itself, for every source', () => {
    for (const id of SOURCE_IDS) {
      expect(() => paramsFor(id, { account: '0.0.2', asOf: AS_OF })).toThrow(ParamError);
      expect(() => paramsFor(id, { account: '0.0.2', asOf: AS_OF }, AS_OF)).toThrow(ParamError);
      expect(() => paramsFor(id, { asOf: 'x' })).toThrow(ParamError);
    }
    const own = JSON.parse('{"account":"0.0.2","asOf":"x"}') as Record<string, string>;
    expect(() => paramsFor('oracle.hbar_usd', own)).toThrow(ParamError);
  });

  it('refuses an asOf that is not seconds.nanos, for every source', () => {
    for (const id of SOURCE_IDS) {
      for (const asOf of BAD_AS_OF) expect(() => paramsFor(id, { account: '0.0.2' }, asOf)).toThrow(ParamError);
    }
  });

  it('refuses an unknown source', () => {
    for (const id of ['http://evil', '__proto__', 'constructor', 'toString']) {
      expect(() => paramsFor(id as SourceId, { account: '0.0.2' })).toThrow(MappingError);
    }
  });

  it('does not alias or mutate the case params and drops unrelated keys', () => {
    const c = { account: '0.0.2', note: 'x' };
    const out = paramsFor('mirror.account', c, AS_OF);
    expect(out).toEqual({ account: '0.0.2', asOf: AS_OF });
    expect(c).toEqual({ account: '0.0.2', note: 'x' });
    expect(out).not.toBe(c);
  });
});
