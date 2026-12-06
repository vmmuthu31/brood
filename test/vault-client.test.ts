import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  AccountId, Client, ContractExecuteTransaction, PrecheckStatusError, PrivateKey, ReceiptStatusError, Status, TransactionId,
} from '@hiero-ledger/sdk';
import { AbiCoder, Interface, computeAddress, getAddress, id, type InterfaceAbi } from 'ethers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { compileSolidity, VAULT_ARTIFACT_PATH, type Compiled, type VaultArtifact } from '../scripts/compile.ts';
import { SubmitError } from '../src/ledger/hcs.ts';
import { breachSigner, coverIdOf, type BreachClaim } from '../src/vault/breach.ts';
import { GAS, hederaVault, vaultClient, type Vault } from '../src/vault/client.ts';
import { evmHarness, testAddress, type EvmHarness, type Hex } from './helpers/evm.ts';

const FEED_SOURCE = `
// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;
contract MockFeed {
  int256 public answer; uint256 public updatedAt; uint8 public decimals = 8;
  function set(int256 a, uint256 t) external { answer = a; updatedAt = t; }
  function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
    return (1, answer, updatedAt, updatedAt, 1);
  }
}`;

const T0 = 1_800_000_000n;
const DAY = 86_400;
const UNITS = 100_000_000n;
const PRICE = 20_000_000n; // $0.20
const COVER = 1_000_000_000n; // $10
const UW = testAddress(1);
const BEN = testAddress(3);
const VAULT_ID = '0.0.4242';
const OPERATOR = '0.0.100';
const TX = '0.0.100@1796000000.000000005';
const EVIDENCE = id('retest evidence') as Hex;
const coder = AbiCoder.defaultAbiCoder();

let artifact: VaultArtifact;
let iface: Interface;
let feedC: Compiled;
beforeAll(() => {
  artifact = JSON.parse(readFileSync(VAULT_ARTIFACT_PATH, 'utf8')) as VaultArtifact;
  iface = new Interface(artifact.abi as InterfaceAbi);
  feedC = compileSolidity({ 'Feed.sol': FEED_SOURCE })['MockFeed']!;
}, 60_000);

afterEach(() => {
  vi.restoreAllMocks();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, (_k, v: unknown) => (typeof v === 'bigint' ? Number(v) : v)), { status });

/** A mirror node in front of the in-process EVM: contract calls run against it, account reads see its balances. */
function mirrorOver(h: EvmHarness, vault: () => Hex, extra: Record<string, unknown> = {}): typeof fetch {
  return (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('https://testnet.mirrornode.hedera.com');
    if (url.pathname === '/api/v1/contracts/call') {
      expect(init?.method).toBe('POST');
      const body = JSON.parse(String(init?.body)) as { to: Hex; data: Hex; block: string };
      expect(body.block).toBe('latest');
      try {
        return json({ result: await h.view(body.to, body.data) });
      } catch {
        return json({ _status: { messages: [{ message: 'CONTRACT_REVERT_EXECUTED' }] } }, 400);
      }
    }
    if (url.pathname === `/api/v1/accounts/${VAULT_ID}`) {
      return new Response(`{"account":"${VAULT_ID}","balance":{"balance":${await h.balanceOf(vault())},"timestamp":"1"}}`);
    }
    if (url.pathname in extra) return json(extra[url.pathname]);
    return json({ _status: { messages: [{ message: 'Not found' }] } }, 404);
  }) as typeof fetch;
}

interface World {
  h: EvmHarness;
  vault: Hex;
  client: Vault;
  examinerKey: PrivateKey;
  setPrice(answer: bigint, at: bigint): Promise<void>;
}

/** Deploys a feed and a vault whose examiner is a fresh hiero ECDSA key; the client sends as the underwriter. */
async function world(): Promise<World> {
  const h = await evmHarness(T0);
  await h.setBalance(UW, 10n ** 14n);
  const examinerKey = PrivateKey.generateECDSA();
  const feed = await h.deploy(UW, feedC.bytecode);
  const feedIface = new Interface(feedC.abi as InterfaceAbi);
  const setPrice = async (answer: bigint, at: bigint) => {
    expect((await h.call(UW, feed, feedIface.encodeFunctionData('set', [answer, at]) as Hex)).ok).toBe(true);
  };
  await setPrice(PRICE, T0);
  const ctor = iface.encodeDeploy([feed, breachSigner(examinerKey).evmAddress, UNITS, 3600n, 15_000n]) as Hex;
  const vault = await h.deploy(UW, artifact.bytecode, ctor);
  const client = vaultClient({
    vaultId: VAULT_ID,
    evmAddress: vault,
    mirrorFetch: mirrorOver(h, () => vault),
    async execute(txId, { data, gas, value }) {
      const r = await h.call(UW, vault, data, value, BigInt(gas));
      if (!r.ok) throw new SubmitError(`reverted ${r.returnData} (transaction ${txId})`, true, 'CONTRACT_REVERT_EXECUTED');
    },
  });
  return { h, vault, client, examinerKey, setPrice };
}

const claimFor = (w: World, over: Partial<BreachClaim> = {}): BreachClaim => ({
  chainId: 296, vault: w.vault, coverId: coverIdOf('svc-1'), evidence: EVIDENCE, breachedAt: Number(T0) + 10, ...over,
});

describe('coverIdOf', () => {
  it('is 0x + sha256 of the service id, stable and distinct', () => {
    const expected = `0x${createHash('sha256').update('svc-1').digest('hex')}`;
    expect(coverIdOf('svc-1')).toBe(expected);
    expect(coverIdOf('svc-1')).toBe(coverIdOf('svc-1'));
    expect(coverIdOf('svc-2')).not.toBe(expected);
    expect(coverIdOf('svc-1')).toMatch(/^0x[0-9a-f]{64}$/);
  });
});

describe('breachSigner', () => {
  it('names the key\'s EVM address', () => {
    const key = PrivateKey.generateECDSA();
    expect(breachSigner(key).evmAddress).toBe(computeAddress(`0x${key.publicKey.toStringRaw()}`).toLowerCase());
  });

  it('refuses an ED25519 key', () => {
    expect(() => breachSigner(PrivateKey.generateED25519())).toThrow(/ECDSA/);
  });

  it('gives v 27 or 28 and a low s', () => {
    const signer = breachSigner(PrivateKey.generateECDSA());
    const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
    for (let i = 0; i < 20; i++) {
      const b = signer.sign({ chainId: 296, vault: testAddress(9), coverId: coverIdOf(`s${i}`), evidence: EVIDENCE, breachedAt: i });
      expect([27, 28]).toContain(b.v);
      expect(BigInt(b.s)).toBeLessThanOrEqual(HALF_N);
      expect(b.r).toMatch(/^0x[0-9a-f]{64}$/);
    }
  });

  it.each([
    ['another chain id', { chainId: 297 as 296 }],
    ['a short vault address', { vault: '0x1234' as Hex }],
    ['a short cover id', { coverId: '0xabcd' as Hex }],
    ['evidence that is not hex', { evidence: `0x${'zz'.repeat(32)}` as Hex }],
    ['a fractional breach time', { breachedAt: 1.5 }],
    ['a negative breach time', { breachedAt: -1 }],
  ])('refuses to sign %s', (_name, over) => {
    const signer = breachSigner(PrivateKey.generateECDSA());
    const claim = { chainId: 296, vault: testAddress(9), coverId: coverIdOf('x'), evidence: EVIDENCE, breachedAt: 5, ...over } as BreachClaim;
    expect(() => signer.sign(claim)).toThrow();
  });
});

describe('vault client on the EVM harness', () => {
  async function covered(w: World) {
    await w.client.deposit('0.0.100@1.000000001', 10_000_000_000n);
    await w.client.issue('0.0.100@1.000000002', { coverId: coverIdOf('svc-1'), beneficiary: BEN, coverageUsdE8: COVER, expiry: Number(T0) + 30 * DAY });
    w.h.setTime(T0 + 20n);
  }

  it('deposits, issues, reads and pays a breach signed by breachSigner', async () => {
    const w = await world();
    await covered(w);
    expect(await w.client.cover(coverIdOf('svc-1'))).toEqual({
      beneficiary: BEN, coverageUsdE8: COVER, expiry: Number(T0) + 30 * DAY, status: 1,
    });
    expect(await w.client.state()).toEqual({ balance: 10_000_000_000n, required: 7_500_000_000n, priceE8: PRICE, updatedAt: Number(T0), balanceAt: 1 });
    const signed = breachSigner(w.examinerKey).sign(claimFor(w));
    await w.client.payout('0.0.100@1.000000003', signed);
    expect(await w.h.balanceOf(BEN)).toBe(5_000_000_000n);
    expect((await w.client.cover(coverIdOf('svc-1'))).status).toBe(2);
    expect(await w.client.state()).toMatchObject({ balance: 5_000_000_000n, required: 0n });
  });

  it('state().balance leaves out what is owed to beneficiaries', async () => {
    const w = await world();
    await covered(w);
    // A beneficiary that cannot take HBAR: a contract with no receive function (the feed).
    const feed = (await w.h.view(w.vault, iface.encodeFunctionData('feed') as Hex)).replace(/^0x0{24}/, '0x') as Hex;
    await w.client.issue('0.0.100@1.000000004', { coverId: coverIdOf('svc-2'), beneficiary: feed, coverageUsdE8: COVER / 10n, expiry: Number(T0) + DAY });
    w.h.setTime(T0 + 30n);
    await w.client.payout('0.0.100@1.000000005', breachSigner(w.examinerKey).sign(claimFor(w, { coverId: coverIdOf('svc-2'), breachedAt: Number(T0) + 25 })));
    expect(await w.h.balanceOf(w.vault)).toBe(10_000_000_000n);
    expect((await w.client.state()).balance).toBe(10_000_000_000n - 500_000_000n);
  });

  it.each([
    ['other evidence', (w: World) => ({ ...breachSigner(w.examinerKey).sign(claimFor(w, { evidence: id('other') as Hex })), claim: claimFor(w) })],
    ['another examiner', (w: World) => breachSigner(PrivateKey.generateECDSA()).sign(claimFor(w))],
    ['a breach before issue', (w: World) => breachSigner(w.examinerKey).sign(claimFor(w, { breachedAt: Number(T0) - 1 }))],
  ])('refuses a payout with %s', async (_name, make) => {
    const w = await world();
    await covered(w);
    const error = await w.client.payout('0.0.100@1.000000003', make(w)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SubmitError);
    expect((await w.client.cover(coverIdOf('svc-1'))).status).toBe(1);
  });

  it('refuses before sending a breach signed for another vault or chain', async () => {
    const w = await world();
    await covered(w);
    const signer = breachSigner(w.examinerKey);
    const other = signer.sign(claimFor(w, { vault: testAddress(77) }));
    await expect(w.client.payout('0.0.100@1.000000003', other)).rejects.toThrow(/another vault/);
    const good = signer.sign(claimFor(w));
    const chain = { ...good, claim: { ...good.claim, chainId: 297 as 296 } };
    await expect(w.client.payout('0.0.100@1.000000003', chain)).rejects.toThrow(/chain/);
  });

  it('expires a cover after grace', async () => {
    const w = await world();
    await covered(w);
    w.h.setTime(T0 + BigInt(32 * DAY));
    await w.setPrice(PRICE, w.h.now());
    await w.client.expire('0.0.100@1.000000006', coverIdOf('svc-1'));
    expect((await w.client.cover(coverIdOf('svc-1'))).status).toBe(3);
  });

  it('gives every write enough gas', async () => {
    const w = await world();
    const used: Record<string, bigint> = {};
    const h = w.h;
    const run = async (name: keyof typeof GAS, data: Hex, value = 0n) => {
      const r = await h.call(UW, w.vault, data, value, BigInt(GAS[name]));
      expect(r.ok, name).toBe(true);
      used[name] = r.gasUsed + 21_000n;
    };
    await run('deposit', iface.encodeFunctionData('deposit') as Hex, 10_000_000_000n);
    await run('issue', iface.encodeFunctionData('issue', [coverIdOf('svc-1'), BEN, COVER, T0 + 99n]) as Hex);
    h.setTime(T0 + 20n);
    const b = breachSigner(w.examinerKey).sign(claimFor(w));
    await run('payout', iface.encodeFunctionData('payout', [b.claim.coverId, b.claim.evidence, b.claim.breachedAt, b.v, b.r, b.s]) as Hex);
    await run('issue', iface.encodeFunctionData('issue', [coverIdOf('svc-2'), BEN, COVER / 10n, T0 + 99n]) as Hex);
    h.setTime(T0 + 99n + BigInt(DAY) + 1n);
    await w.setPrice(PRICE, h.now());
    await run('expire', iface.encodeFunctionData('expire', [coverIdOf('svc-2')]) as Hex);
    expect(Object.keys(used).sort()).toEqual(['deposit', 'expire', 'issue', 'payout']);
    for (const [name, gas] of Object.entries(used)) expect(gas * 2n, name).toBeLessThanOrEqual(BigInt(GAS[name as keyof typeof GAS]));
  });
});

describe('vault reads from canned mirror answers', () => {
  const EVM = '0x00000000000000000000000000000000000010a2' as Hex;
  function canned(answers: Record<string, () => Response>) {
    const asked: { url: string; body?: unknown }[] = [];
    const mirrorFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
      asked.push({ url: url.pathname, body });
      const selector = (body as { data?: string } | undefined)?.data?.slice(0, 10);
      const answer = answers[selector ?? url.pathname] ?? answers[url.pathname];
      return answer ? answer() : json({}, 404);
    }) as typeof fetch;
    return { asked, client: vaultClient({ vaultId: VAULT_ID, evmAddress: EVM, mirrorFetch, execute: async () => {} }) };
  }
  const sel = (fn: string) => new Interface(artifact.abi as InterfaceAbi).getFunction(fn)!.selector;
  const result = (types: string[], values: unknown[]) => () => json({ result: coder.encode(types, values) });

  it('decodes covers()', async () => {
    const { client, asked } = canned({
      [sel('covers')]: result(['address', 'uint256', 'uint64', 'uint8'], [getAddress(BEN), 123n, 1_900_000_000n, 2]),
    });
    expect(await client.cover(coverIdOf('a'))).toEqual({ beneficiary: BEN, coverageUsdE8: 123n, expiry: 1_900_000_000, status: 2 });
    expect(asked[0]).toEqual({
      url: '/api/v1/contracts/call',
      body: { block: 'latest', estimate: false, to: EVM, data: iface.encodeFunctionData('covers', [coverIdOf('a')]) },
    });
  });

  it('decodes state(), reading a balance past 2^53 exactly', async () => {
    const feedAddr = testAddress(50);
    const { client } = canned({
      [`/api/v1/accounts/${VAULT_ID}`]: () => new Response('{"balance":{"balance":9007199254740993,"timestamp":"1796000002.123456789"}}'),
      [sel('totalOwed')]: result(['uint256'], [3n]),
      [sel('required')]: result(['uint256'], [77n]),
      [sel('feed')]: result(['address'], [feedAddr]),
      '0xfeaf968c': result(['uint80', 'int256', 'uint256', 'uint256', 'uint80'], [1n, PRICE, 5n, 1_800_000_123n, 1n]),
    });
    // balanceAt: when the mirror node's balance snapshot was taken, in seconds.
    expect(await client.state()).toEqual({ balance: 9007199254740990n, required: 77n, priceE8: PRICE, updatedAt: 1_800_000_123, balanceAt: 1796000002.123456789 });
  });

  it('reads an account\'s EVM address', async () => {
    const { client } = canned({ '/api/v1/accounts/0.0.77': () => json({ evm_address: '0x' + 'AB'.repeat(20) }) });
    expect(await client.evmAddressOf('0.0.77')).toBe('0x' + 'ab'.repeat(20));
    await expect(client.evmAddressOf('not an id')).rejects.toThrow();
  });

  it.each([
    ['a non-200 answer', () => json({ _status: {} }, 500)],
    ['a 400 revert', () => json({ _status: { messages: [{ message: 'CONTRACT_REVERT_EXECUTED' }] } }, 400)],
    ['no result', () => json({})],
    ['a result that is not hex', () => json({ result: 'hello' })],
    ['a short result', () => json({ result: '0x1234' })],
    ['a body that is not JSON', () => new Response('<html>')],
  ])('throws on %s', async (_name, answer) => {
    const { client } = canned({ '/api/v1/contracts/call': answer, '/api/v1/accounts/0.0.77': answer });
    await expect(client.cover(coverIdOf('a'))).rejects.toThrow();
    await expect(client.state()).rejects.toThrow();
    await expect(client.evmAddressOf('0.0.77')).rejects.toThrow();
  });

  it('throws on a malformed account answer', async () => {
    for (const body of [{}, { evm_address: '0x12' }, { evm_address: null }]) {
      const { client } = canned({ '/api/v1/accounts/0.0.77': () => json(body), [`/api/v1/accounts/${VAULT_ID}`]: () => json({ balance: body }) });
      await expect(client.evmAddressOf('0.0.77')).rejects.toThrow();
    }
    const { client } = canned({ [`/api/v1/accounts/${VAULT_ID}`]: () => json({ balance: { balance: 'x' } }), [sel('totalOwed')]: result(['uint256'], [0n]) });
    await expect(client.state()).rejects.toThrow();
  });

  describe('payoutOf', () => {
    const PATH = '/api/v1/contracts/results/0.0.100-1796000000-000000005';
    const log = (name: string, args: unknown[], over: Record<string, unknown> = {}) => {
      const { topics, data } = iface.encodeEventLog(name, args);
      return { address: EVM, contract_id: VAULT_ID, topics, data, ...over };
    };
    const cover = coverIdOf('svc-1');

    it('sums what was paid and what was credited, from the vault\'s own events only', async () => {
      const { client } = canned({
        [PATH]: () => json({ result: 'SUCCESS', logs: [
          log('Paid', [cover, 700n, EVIDENCE]),
          log('Credited', [cover, BEN, 200n]),
          // A look-alike from another contract, such as a beneficiary's.
          log('Paid', [cover, 9_999n, EVIDENCE], { address: testAddress(9), contract_id: '0.0.999' }),
        ] }),
      });
      expect(await client.payoutOf(TX)).toEqual({ paid: 700n, credited: 200n });
    });

    it('is undefined until the mirror node shows the result, and zero for a failed payout', async () => {
      expect(await canned({}).client.payoutOf(TX)).toBeUndefined();
      const { client } = canned({ [PATH]: () => json({ result: 'CONTRACT_REVERT_EXECUTED', logs: [] }) });
      expect(await client.payoutOf(TX)).toEqual({ paid: 0n, credited: 0n });
      await expect(client.payoutOf('nonsense')).rejects.toThrow(TypeError);
    });
  });

  describe('revertOf and consensusTimeOf', () => {
    const RESULT = '/api/v1/contracts/results/0.0.100-1796000000-000000005';
    const TXN = '/api/v1/transactions/0.0.100-1796000000-000000005';

    it('names the vault error a call reverted with', async () => {
      const data = iface.encodeErrorResult('BadBreachTime', []);
      expect(await canned({ [RESULT]: () => json({ result: 'CONTRACT_REVERT_EXECUTED', error_message: data }) }).client.revertOf(TX)).toBe('BadBreachTime');
      expect(await canned({ [RESULT]: () => json({ result: 'CONTRACT_REVERT_EXECUTED', error_message: 'CONTRACT_REVERT_EXECUTED' }) }).client.revertOf(TX)).toBeNull();
      expect(await canned({}).client.revertOf(TX)).toBeUndefined();
    });

    it('reads the consensus second of the transaction itself', async () => {
      const { client } = canned({ [TXN]: () => json({ transactions: [
        { result: 'SUCCESS', nonce: 1, consensus_timestamp: '1796000003.000000001' },
        { result: 'SUCCESS', nonce: 0, consensus_timestamp: '1796000002.123456789' },
      ] }) });
      expect(await client.consensusTimeOf(TX)).toBe(1796000002);
      expect(await canned({}).client.consensusTimeOf(TX)).toBeUndefined();
      const failed = canned({ [TXN]: () => json({ transactions: [{ result: 'CONTRACT_REVERT_EXECUTED', nonce: 0, consensus_timestamp: '1.0' }] }) });
      expect(await failed.client.consensusTimeOf(TX)).toBeUndefined();
    });
  });

  describe('txStatus', () => {
    const PATH = '/api/v1/transactions/0.0.100-1796000000-000000005';
    const NEWEST = '/api/v1/transactions';
    // Valid start 1796000000.000000005; the id can land until 120 s after it, and 60 s more are waited.
    const LAST_CHANCE = '1796000180.000000005';
    const newest = (timestamp = '1796000001.000000000') => () => json({ transactions: [{ consensus_timestamp: timestamp }] });
    const tx = (result: string, nonce = 0, scheduled = false) => ({ result, nonce, scheduled, transaction_id: '0.0.100-1796000000-000000005' });
    it.each([
      ['success', [tx('SUCCESS')], 'success'],
      ['a success beside a duplicate', [tx('DUPLICATE_TRANSACTION'), tx('SUCCESS')], 'success'],
      ['a revert', [tx('CONTRACT_REVERT_EXECUTED')], 'failed'],
      ['only a duplicate', [tx('DUPLICATE_TRANSACTION')], 'unknown'],
      ['only a child that succeeded', [tx('CONTRACT_REVERT_EXECUTED'), tx('SUCCESS', 1)], 'failed'],
      ['nothing', [], 'unknown'],
    ] as const)('reads %s', async (_name, transactions, expected) => {
      const { client } = canned({ [NEWEST]: newest(), [PATH]: () => json({ transactions }) });
      expect(await client.txStatus(TX)).toBe(expected);
    });

    it('reads the newest consensus time before looking the id up', async () => {
      const { client, asked } = canned({ [NEWEST]: newest(), [PATH]: () => json({ transactions: [] }) });
      await client.txStatus(TX);
      expect(asked.map((a) => a.url)).toEqual([NEWEST, PATH]);
    });

    it.each([
      ['absent, mirror at the last chance', undefined, LAST_CHANCE, 'unknown'],
      ['absent, mirror one nanosecond past it', undefined, '1796000180.000000006', 'failed'],
      ['an empty list, mirror past it', [], '1796000200.000000000', 'failed'],
      ['only a duplicate, mirror past it', [tx('DUPLICATE_TRANSACTION')], '1796000200.000000000', 'unknown'],
      ['a success, mirror past it', [tx('SUCCESS')], '1796000200.000000000', 'success'],
    ] as const)('reads an id %s', async (_name, transactions, at, expected) => {
      const answers: Record<string, () => Response> = { [NEWEST]: newest(at) };
      if (transactions !== undefined) answers[PATH] = () => json({ transactions });
      expect(await canned(answers).client.txStatus(TX)).toBe(expected);
    });

    it('reads unknown when the mirror names no newest transaction, and throws on failures', async () => {
      expect(await canned({ [NEWEST]: () => json({ transactions: [] }) }).client.txStatus(TX)).toBe('unknown');
      await expect(canned({}).client.txStatus(TX)).rejects.toThrow();
      await expect(canned({ [NEWEST]: newest(), [PATH]: () => json({}, 500) }).client.txStatus(TX)).rejects.toThrow();
      await expect(canned({ [NEWEST]: newest(), [PATH]: () => json({ transactions: 'x' }) }).client.txStatus(TX)).rejects.toThrow();
      await expect(canned({ [NEWEST]: () => json({ transactions: [{ consensus_timestamp: 'soon' }] }) }).client.txStatus(TX)).rejects.toThrow();
      await expect(canned({ [NEWEST]: newest() }).client.txStatus('nonsense')).rejects.toThrow();
    });
  });

  it('refuses a deposit above 2^63 - 1 tinybars before sending', async () => {
    let sent = 0;
    const client = vaultClient({ vaultId: VAULT_ID, evmAddress: EVM, mirrorFetch: (async () => json({}, 404)) as typeof fetch, execute: async () => { sent++; } });
    await expect(client.deposit(TX, 2n ** 63n)).rejects.toThrow(RangeError);
    await client.deposit(TX, 2n ** 63n - 1n);
    expect(sent).toBe(1);
  });
});

describe('hederaVault', () => {
  const key = PrivateKey.generateECDSA();
  const keyText = key.toStringRaw();
  const ok = { operatorId: OPERATOR, operatorKey: keyText, vaultId: VAULT_ID, mirrorFetch: (async () => json({}, 404)) as typeof fetch };
  const failed = (run: Promise<unknown>) => run.catch((e: unknown) => e) as Promise<SubmitError>;

  function network(receipt: () => Promise<{ status: Status }>) {
    return vi.spyOn(ContractExecuteTransaction.prototype, 'execute').mockImplementation(async function (this: ContractExecuteTransaction) {
      return {
        transactionId: this.transactionId,
        getReceiptQuery: () => ({ execute: receipt }),
        getReceipt: () => Promise.reject(new Error('getReceipt may send again under another id')),
      } as never;
    });
  }

  it('rejects a bad key, account or vault id without echoing it', () => {
    for (const o of [
      { ...ok, operatorKey: 'not-a-key-SECRET' },
      { ...ok, operatorId: keyText, operatorKey: OPERATOR },
      { ...ok, vaultId: keyText },
    ]) {
      let message = '';
      try {
        hederaVault(o);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toBe('');
      expect(message).not.toContain('SECRET');
      expect(message).not.toContain(keyText);
    }
  });

  it('names the vault\'s long-zero EVM address unless told another', () => {
    expect(hederaVault(ok).evmAddress).toBe('0x0000000000000000000000000000000000001092');
    expect(hederaVault({ ...ok, evmAddress: testAddress(5) }).evmAddress).toBe(testAddress(5));
  });

  describe('with an explicit EVM address', () => {
    const OTHER = testAddress(5);
    function mirrorNaming(evm: unknown) {
      const asked: string[] = [];
      const mirrorFetch = (async (input: string | URL) => {
        const url = new URL(String(input));
        asked.push(url.pathname);
        if (url.pathname === `/api/v1/contracts/${VAULT_ID}`) return evm === 500 ? json({}, 500) : json({ contract_id: VAULT_ID, evm_address: evm });
        if (url.pathname === '/api/v1/contracts/call') {
          return json({ result: coder.encode(['address', 'uint256', 'uint64', 'uint8'], [getAddress(BEN), 1n, 2n, 1]) });
        }
        return json({}, 404);
      }) as typeof fetch;
      return { asked, mirrorFetch };
    }

    it('checks it against the mirror once, then reads and writes', async () => {
      const execute = network(async () => ({ status: Status.Success }));
      const { asked, mirrorFetch } = mirrorNaming(OTHER.toUpperCase().replace('0X', '0x'));
      const vault = hederaVault({ ...ok, mirrorFetch, evmAddress: OTHER });
      expect((await vault.cover(coverIdOf('s'))).status).toBe(1);
      await vault.deposit(TX, 1n);
      expect(asked.filter((p) => p === `/api/v1/contracts/${VAULT_ID}`)).toHaveLength(1);
      expect(asked[0]).toBe(`/api/v1/contracts/${VAULT_ID}`);
      expect(execute).toHaveBeenCalledOnce();
    });

    it('refuses every read and write when the mirror names another address', async () => {
      const execute = network(async () => ({ status: Status.Success }));
      const { asked, mirrorFetch } = mirrorNaming(testAddress(6));
      const vault = hederaVault({ ...ok, mirrorFetch, evmAddress: OTHER });
      await expect(vault.cover(coverIdOf('s'))).rejects.toThrow(/EVM address/);
      await expect(vault.deposit(TX, 1n)).rejects.toThrow(/EVM address/);
      const b = breachSigner(key).sign({ chainId: 296, vault: OTHER, coverId: coverIdOf('s'), evidence: EVIDENCE, breachedAt: 7 });
      await expect(vault.payout(TX, b)).rejects.toThrow(/EVM address/);
      await expect(vault.state()).rejects.toThrow(/EVM address/);
      expect(execute).not.toHaveBeenCalled();
      expect(asked).not.toContain('/api/v1/contracts/call');
    });

    it('tries the check again after the mirror fails', async () => {
      network(async () => ({ status: Status.Success }));
      let evm: unknown = 500;
      const asked: string[] = [];
      const mirrorFetch = (async (input: string | URL) => {
        asked.push(new URL(String(input)).pathname);
        return evm === 500 ? json({}, 500) : json({ evm_address: evm });
      }) as typeof fetch;
      const vault = hederaVault({ ...ok, mirrorFetch, evmAddress: OTHER });
      await expect(vault.deposit(TX, 1n)).rejects.toThrow(/HTTP 500/);
      evm = OTHER;
      await vault.deposit(TX, 1n);
      expect(asked).toEqual([`/api/v1/contracts/${VAULT_ID}`, `/api/v1/contracts/${VAULT_ID}`]);
    });
  });

  it('sends a payout under the given id, once, with explicit gas, and closes its client', async () => {
    const close = vi.spyOn(Client.prototype, 'close');
    const receipt = vi.fn(async () => ({ status: Status.Success }));
    const execute = network(receipt);
    const vault = hederaVault(ok);
    const b = breachSigner(key).sign({ chainId: 296, vault: vault.evmAddress, coverId: coverIdOf('s'), evidence: EVIDENCE, breachedAt: 7 });
    expect(await vault.payout(TX, b)).toEqual({ txId: TX });
    const sent = execute.mock.contexts[0] as ContractExecuteTransaction;
    expect(sent.transactionId?.toString()).toBe(TransactionId.fromString(TX).toString());
    expect(sent.transactionValidDuration).toBe(120);
    expect(sent.regenerateTransactionId).toBe(false);
    expect(sent.maxAttempts).toBe(1);
    expect(sent.contractId?.toString()).toBe(VAULT_ID);
    expect(sent.gas?.toNumber()).toBe(GAS.payout);
    expect(Buffer.from(sent.functionParameters!).toString('hex')).toBe(
      iface.encodeFunctionData('payout', [b.claim.coverId, EVIDENCE, 7, b.v, b.r, b.s]).slice(2),
    );
    expect(execute).toHaveBeenCalledOnce();
    expect(receipt).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it('pays the deposit amount in tinybars and sends issue and expire with their own gas', async () => {
    const execute = network(async () => ({ status: Status.Success }));
    const vault = hederaVault(ok);
    await vault.deposit(TX, 12_345n);
    await vault.issue(TX, { coverId: coverIdOf('s'), beneficiary: BEN, coverageUsdE8: COVER, expiry: 1_900_000_000 });
    await vault.expire(TX, coverIdOf('s'));
    const [dep, iss, exp] = execute.mock.contexts as ContractExecuteTransaction[];
    expect(dep!.payableAmount?.toTinybars().toString()).toBe('12345');
    expect(dep!.gas?.toNumber()).toBe(GAS.deposit);
    expect(iss!.gas?.toNumber()).toBe(GAS.issue);
    expect(exp!.gas?.toNumber()).toBe(GAS.expire);
    expect(Buffer.from(iss!.functionParameters!).toString('hex')).toBe(
      iface.encodeFunctionData('issue', [coverIdOf('s'), BEN, COVER, 1_900_000_000]).slice(2),
    );
  });

  it('refuses a transaction id of another account, or bad arguments, before sending', async () => {
    const execute = network(async () => ({ status: Status.Success }));
    const vault = hederaVault(ok);
    const error = await failed(vault.deposit('0.0.999@1796000000.000000005', 1n));
    expect(error).toBeInstanceOf(SubmitError);
    expect(error.rejected).toBe(false);
    await expect(vault.deposit(TX, 0n)).rejects.toThrow();
    await expect(vault.issue(TX, { coverId: '0x12', beneficiary: BEN, coverageUsdE8: 1n, expiry: 1 })).rejects.toThrow();
    await expect(vault.issue(TX, { coverId: coverIdOf('s'), beneficiary: BEN, coverageUsdE8: 0n, expiry: 1 })).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });

  const precheck = (status: Status) =>
    new PrecheckStatusError({ nodeId: AccountId.fromString('0.0.3'), status, transactionId: TransactionId.fromString(TX), contractFunctionResult: null });
  const receiptError = (status: Status) =>
    new ReceiptStatusError({ status, transactionId: TransactionId.fromString(TX), transactionReceipt: {} as never });

  it.each([
    ['a precheck refusal', () => vi.spyOn(ContractExecuteTransaction.prototype, 'execute').mockRejectedValue(precheck(Status.InsufficientPayerBalance)), true],
    ['a duplicate at precheck', () => vi.spyOn(ContractExecuteTransaction.prototype, 'execute').mockRejectedValue(precheck(Status.DuplicateTransaction)), false],
    ['a timeout', () => vi.spyOn(ContractExecuteTransaction.prototype, 'execute').mockRejectedValue(new Error(`timeout ${keyText}`)), false],
    ['a revert receipt', () => network(() => Promise.reject(receiptError(Status.ContractRevertExecuted))), true],
    ['a failed receipt returned', () => network(async () => ({ status: Status.InsufficientGas })), true],
    ['an unknown receipt', () => network(() => Promise.reject(receiptError(Status.Unknown))), false],
    ['a lost receipt', () => network(() => Promise.reject(new Error(`lost ${key.toStringDer()}`))), false],
  ])('reports %s without key text', async (_name, arrange, rejected) => {
    arrange();
    const error = await failed(hederaVault(ok).deposit(TX, 5n));
    expect(error).toBeInstanceOf(SubmitError);
    expect(error.rejected).toBe(rejected);
    expect(error.message).toContain(TX);
    expect(error.message).not.toContain(keyText);
    expect(error.message).not.toContain(key.toStringDer());
    expect(error.cause).toBeUndefined();
  });
});
