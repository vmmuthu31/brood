import { readFileSync } from 'node:fs';
import { AbiCoder, Interface, SigningKey, computeAddress, id, keccak256, toUtf8Bytes, type InterfaceAbi, type Result } from 'ethers';
import { beforeAll, describe, expect, it } from 'vitest';
import { artifactJson, compileSolidity, vaultArtifact, VAULT_ARTIFACT_PATH, type Compiled, type VaultArtifact } from '../scripts/compile.ts';
import { evmHarness, testAddress, type CallResult, type EvmHarness, type Hex } from './helpers/evm.ts';

// Test-only Solidity: a price feed with settable answer/updatedAt, a beneficiary that can refuse HBAR and claim
// later, and a beneficiary that tries to re-enter the vault while it is being paid.
const HELPERS = `
// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;
contract MockFeed {
  int256 public answer; uint256 public updatedAt; uint8 public decimals = 8;
  function set(int256 a, uint256 t) external { answer = a; updatedAt = t; }
  function setDecimals(uint8 d) external { decimals = d; }
  function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
    return (1, answer, updatedAt, updatedAt, 1);
  }
}
interface IClaim { function claim() external; }
contract Refuser {
  bool public refuse = true;
  function setRefuse(bool r) external { refuse = r; }
  function claimFrom(address v) external { IClaim(v).claim(); }
  receive() external payable { require(!refuse, "refused"); }
}
contract Reenterer {
  address public vault; bytes public payload; bool public reentered; uint256 public received;
  function arm(address v, bytes calldata p) external { vault = v; payload = p; }
  receive() external payable {
    received += msg.value;
    (bool ok, ) = vault.call(payload);
    if (ok) reentered = true;
  }
}
contract GasHungry {
  receive() external payable { require(gasleft() > 500_000, "hungry"); }
}
contract Burner {
  receive() external payable { while (true) {} }
}
`;

const T0 = 1_800_000_000n;
const DAY = 86_400n;
const UNITS = 100_000_000n; // tinybars per HBAR
const MAX_AGE = 3_600n;
const RATIO = 15_000n;
const PRICE = 20_000_000n; // $0.20 per HBAR, 8 decimals
const COVER = 1_000_000_000n; // $10.00
const NEED = 7_500_000_000n; // $10 / $0.20 = 50 HBAR, times 1.5
const UW = testAddress(1);
const OTHER = testAddress(2);
const BEN = testAddress(3);
const EXAMINER_KEY = new SigningKey(id('brood test examiner key'));
const IMPOSTOR_KEY = new SigningKey(id('brood test impostor key'));
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const coder = AbiCoder.defaultAbiCoder();
const cid = (n: number) => id(`cover-${n}`) as Hex;
const EVIDENCE = id('retest evidence') as Hex;

let artifact: VaultArtifact;
let vaultIface: Interface;
let helpers: Record<string, Compiled>;
const feedIface = () => new Interface(helpers['MockFeed']!.abi as InterfaceAbi);
const refIface = () => new Interface(helpers['Refuser']!.abi as InterfaceAbi);
const reIface = () => new Interface(helpers['Reenterer']!.abi as InterfaceAbi);

beforeAll(() => {
  artifact = JSON.parse(readFileSync(VAULT_ARTIFACT_PATH, 'utf8')) as VaultArtifact;
  vaultIface = new Interface(artifact.abi as InterfaceAbi);
  helpers = compileSolidity({ 'Helpers.sol': HELPERS });
}, 60_000);

interface Fx {
  h: EvmHarness;
  feed: Hex;
  vault: Hex;
  send(from: Hex, fn: string, args?: unknown[], value?: bigint, gasLimit?: bigint): Promise<CallResult>;
  read(fn: string, args?: unknown[]): Promise<Result>;
  setPrice(answer: bigint, updatedAt: bigint): Promise<void>;
  sign(a: { id: Hex; breachedAt: bigint; evidence?: Hex; key?: SigningKey; vault?: Hex; chainId?: bigint }): { v: number; r: string; s: string };
  payoutArgs(coverId: Hex, breachedAt: bigint, sig: { v: number; r: string; s: string }, evidence?: Hex): unknown[];
}

async function deployVault(h: EvmHarness, feed: Hex, args: { ratio?: bigint; examiner?: string } = {}): Promise<Hex> {
  const ctor = vaultIface.encodeDeploy([feed, args.examiner ?? computeAddress(EXAMINER_KEY.publicKey), UNITS, MAX_AGE, args.ratio ?? RATIO]);
  return h.deploy(UW, artifact.bytecode, ctor as Hex);
}

async function setup(): Promise<Fx> {
  const h = await evmHarness(T0);
  await h.setBalance(UW, 10n ** 14n);
  await h.setBalance(OTHER, 10n ** 14n);
  const feed = await h.deploy(OTHER, helpers['MockFeed']!.bytecode);
  const fx: Fx = {
    h, feed, vault: '0x',
    async send(from, fn, args = [], value = 0n, gasLimit) {
      return h.call(from, fx.vault, vaultIface.encodeFunctionData(fn, args) as Hex, value, gasLimit);
    },
    async read(fn, args = []) {
      return vaultIface.decodeFunctionResult(fn, await h.view(fx.vault, vaultIface.encodeFunctionData(fn, args) as Hex));
    },
    async setPrice(answer, updatedAt) {
      const r = await h.call(OTHER, feed, feedIface().encodeFunctionData('set', [answer, updatedAt]) as Hex);
      expect(r.ok).toBe(true);
    },
    sign({ id: coverId, breachedAt, evidence = EVIDENCE, key = EXAMINER_KEY, vault = fx.vault, chainId = 296n }) {
      const digest = keccak256(coder.encode(
        ['bytes32', 'uint256', 'address', 'bytes32', 'bytes32', 'uint64'],
        [keccak256(toUtf8Bytes('brood.breach.v1')), chainId, vault, coverId, evidence, breachedAt],
      ));
      const sig = key.sign(digest);
      return { v: sig.v, r: sig.r, s: sig.s };
    },
    payoutArgs(coverId, breachedAt, sig, evidence = EVIDENCE) {
      return [coverId, evidence, breachedAt, sig.v, sig.r, sig.s];
    },
  };
  await fx.setPrice(PRICE, T0);
  fx.vault = await deployVault(h, feed);
  return fx;
}

const errorName = (r: CallResult): string | undefined => {
  if (r.ok) return undefined;
  if (r.returnData.length < 10) return `raw:${r.returnData}:${r.error ?? ''}`;
  return vaultIface.parseError(r.returnData)?.name ?? `raw:${r.returnData}`;
};
const events = (r: CallResult) => r.logs.map((l) => vaultIface.parseLog(l)).filter((e) => e !== null);

async function funded(amount = NEED): Promise<Fx> {
  const fx = await setup();
  expect((await fx.send(OTHER, 'deposit', [], amount)).ok).toBe(true);
  return fx;
}

async function issued(amount = NEED, beneficiary: Hex = BEN): Promise<Fx> {
  const fx = await funded(amount);
  const r = await fx.send(UW, 'issue', [cid(1), beneficiary, COVER, T0 + 30n * DAY]);
  expect(errorName(r)).toBeUndefined();
  return fx;
}

describe('WarrantyVault: construction and deposit', () => {
  it('records the deployer as underwriter and the constructor values', async () => {
    const fx = await setup();
    expect((await fx.read('underwriter'))[0].toLowerCase()).toBe(UW);
    expect((await fx.read('unitsPerHbar'))[0]).toBe(UNITS);
    expect((await fx.read('minRatioBps'))[0]).toBe(RATIO);
    expect((await fx.read('totalOwed'))[0]).toBe(0n);
  });

  it('refuses a ratio below 100% and a feed that is not 8 decimals', async () => {
    const fx = await setup();
    await expect(deployVault(fx.h, fx.feed, { ratio: 9_999n })).rejects.toThrow(/deploy failed/);
    await fx.h.call(OTHER, fx.feed, feedIface().encodeFunctionData('setDecimals', [18]) as Hex);
    await expect(deployVault(fx.h, fx.feed)).rejects.toThrow(/deploy failed/);
  });

  it('anyone may deposit', async () => {
    const fx = await setup();
    const r = await fx.send(OTHER, 'deposit', [], 123n);
    expect(r.ok).toBe(true);
    expect(events(r).map((e) => e.name)).toEqual(['Deposited']);
    expect(await fx.h.balanceOf(fx.vault)).toBe(123n);
  });
});

describe('WarrantyVault: issue', () => {
  it('issues cover that exactly fits the collateral', async () => {
    const fx = await funded(NEED);
    const r = await fx.send(UW, 'issue', [cid(1), BEN, COVER, T0 + 30n * DAY]);
    expect(errorName(r)).toBeUndefined();
    expect(events(r).map((e) => e.name)).toEqual(['Issued']);
    const c = await fx.read('covers', [cid(1)]);
    expect([c[0].toLowerCase(), c[1], c[2], c[3]]).toEqual([BEN, COVER, T0 + 30n * DAY, 1n]);
    expect((await fx.read('required'))[0]).toBe(NEED);
    expect((await fx.read('totalCoverageUsdE8'))[0]).toBe(COVER);
  });

  it('refuses cover beyond the collateral by one unit', async () => {
    const fx = await funded(NEED - 1n);
    const r = await fx.send(UW, 'issue', [cid(1), BEN, COVER, T0 + 30n * DAY]);
    expect(errorName(r)).toBe('Undercollateralized');
    expect((await fx.read('covers', [cid(1)]))[3]).toBe(0n);
  });

  it('rounds required collateral up', async () => {
    const fx = await funded(10n);
    await fx.setPrice(70_000_000n, T0);
    expect((await fx.send(UW, 'issue', [cid(1), BEN, 1n, T0 + DAY])).ok).toBe(true);
    // 1e-8 USD * 1e8 units / 0.7 USD * 1.5 = 2.14 units -> 3
    expect((await fx.read('required'))[0]).toBe(3n);
  });

  it('refuses a used id, zero coverage, a past or present expiry and a zero beneficiary', async () => {
    const fx = await issued(NEED * 3n);
    expect(errorName(await fx.send(UW, 'issue', [cid(1), BEN, 1n, T0 + DAY]))).toBe('UsedId');
    expect(errorName(await fx.send(UW, 'issue', [cid(2), BEN, 0n, T0 + DAY]))).toBe('ZeroCoverage');
    expect(errorName(await fx.send(UW, 'issue', [cid(2), BEN, 1n, T0]))).toBe('BadExpiry');
    expect(errorName(await fx.send(UW, 'issue', [cid(2), BEN, 1n, T0 - 1n]))).toBe('BadExpiry');
    expect(errorName(await fx.send(UW, 'issue', [cid(2), '0x' + '00'.repeat(20), 1n, T0 + DAY]))).toBe('ZeroBeneficiary');
  });

  it('refuses issue from anyone but the underwriter', async () => {
    const fx = await funded();
    expect(errorName(await fx.send(OTHER, 'issue', [cid(1), BEN, COVER, T0 + DAY]))).toBe('NotUnderwriter');
  });
});

describe('WarrantyVault: price checks', () => {
  it('accepts a price exactly maxPriceAge old and refuses an older one everywhere', async () => {
    const fx = await issued(NEED * 2n);
    fx.h.setTime(T0 + MAX_AGE);
    expect((await fx.read('required'))[0]).toBe(NEED);
    fx.h.setTime(T0 + MAX_AGE + 1n);
    expect(errorName(await fx.send(UW, 'issue', [cid(2), BEN, 1n, T0 + DAY]))).toBe('StalePrice');
    expect(errorName(await fx.send(UW, 'withdraw', [1n]))).toBe('StalePrice');
    const sig = fx.sign({ id: cid(1), breachedAt: T0 });
    expect(errorName(await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, sig)))).toBe('StalePrice');
    await expect(fx.read('required')).rejects.toThrow(/reverted/);
  });

  it('refuses a zero or negative price', async () => {
    for (const bad of [0n, -1n]) {
      const fx = await issued(NEED * 2n);
      await fx.setPrice(bad, T0);
      expect(errorName(await fx.send(UW, 'issue', [cid(2), BEN, 1n, T0 + DAY]))).toBe('BadPrice');
      expect(errorName(await fx.send(UW, 'withdraw', [1n]))).toBe('BadPrice');
      const sig = fx.sign({ id: cid(1), breachedAt: T0 });
      expect(errorName(await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, sig)))).toBe('BadPrice');
      await expect(fx.read('required')).rejects.toThrow(/reverted/);
    }
  });

  it('refuses a price stamped in the future', async () => {
    const fx = await issued(NEED * 2n);
    await fx.setPrice(PRICE, T0 + 1n);
    expect(errorName(await fx.send(UW, 'withdraw', [1n]))).toBe('StalePrice');
  });
});

describe('WarrantyVault: payout', () => {
  it('pays the beneficiary on a good examiner signature and frees the collateral', async () => {
    const fx = await issued(NEED);
    fx.h.setTime(T0 + DAY);
    await fx.setPrice(PRICE, T0 + DAY);
    const sig = fx.sign({ id: cid(1), breachedAt: T0 + 100n });
    const r = await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0 + 100n, sig));
    expect(errorName(r)).toBeUndefined();
    const paid = events(r).find((e) => e.name === 'Paid')!;
    expect([paid.args[0], paid.args[1], paid.args[2]]).toEqual([cid(1), 5_000_000_000n, EVIDENCE]);
    expect(await fx.h.balanceOf(BEN)).toBe(5_000_000_000n);
    expect(await fx.h.balanceOf(fx.vault)).toBe(NEED - 5_000_000_000n);
    expect((await fx.read('covers', [cid(1)]))[3]).toBe(2n);
    expect((await fx.read('required'))[0]).toBe(0n);
    expect((await fx.send(UW, 'withdraw', [NEED - 5_000_000_000n])).ok).toBe(true);
  });

  it('accepts v given as a recovery id (0/1)', async () => {
    const fx = await issued(NEED);
    const sig = fx.sign({ id: cid(1), breachedAt: T0 });
    const r = await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, { ...sig, v: sig.v - 27 }));
    expect(errorName(r)).toBeUndefined();
  });

  it('refuses a wrong signer, another vault, another chain, other evidence and a high-s signature', async () => {
    const fx = await issued(NEED);
    const other = await deployVault(fx.h, fx.feed);
    const bad = [
      fx.sign({ id: cid(1), breachedAt: T0, key: IMPOSTOR_KEY }),
      fx.sign({ id: cid(1), breachedAt: T0, vault: other }),
      fx.sign({ id: cid(1), breachedAt: T0, chainId: 295n }),
      fx.sign({ id: cid(1), breachedAt: T0, evidence: id('other evidence') as Hex }),
    ];
    for (const sig of bad) {
      expect(errorName(await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, sig)))).toBe('BadSignature');
    }
    const good = fx.sign({ id: cid(1), breachedAt: T0 });
    const highS = { v: good.v === 27 ? 28 : 27, r: good.r, s: '0x' + (SECP_N - BigInt(good.s)).toString(16).padStart(64, '0') };
    expect(errorName(await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, highS)))).toBe('BadSignature');
    expect(errorName(await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, { ...good, v: 29 })))).toBe('BadSignature');
    expect(await fx.h.balanceOf(BEN)).toBe(0n);
    expect((await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, good))).ok).toBe(true);
  });

  it('refuses a replay', async () => {
    const fx = await issued(NEED * 2n);
    const sig = fx.sign({ id: cid(1), breachedAt: T0 });
    expect((await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, sig))).ok).toBe(true);
    expect(errorName(await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, sig)))).toBe('NotLive');
    expect(await fx.h.balanceOf(BEN)).toBe(5_000_000_000n);
  });

  it('refuses an unknown cover', async () => {
    const fx = await issued(NEED);
    const sig = fx.sign({ id: cid(9), breachedAt: T0 });
    expect(errorName(await fx.send(OTHER, 'payout', fx.payoutArgs(cid(9), T0, sig)))).toBe('NotLive');
  });

  it('refuses a breach after expiry or in the future, and pays one at expiry during grace', async () => {
    const fx = await issued(NEED);
    const expiry = T0 + 30n * DAY;
    fx.h.setTime(expiry + DAY / 2n);
    await fx.setPrice(PRICE, expiry + DAY / 2n);
    const late = fx.sign({ id: cid(1), breachedAt: expiry + 1n });
    expect(errorName(await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), expiry + 1n, late)))).toBe('BadBreachTime');
    const fx2 = await issued(NEED);
    const future = fx2.sign({ id: cid(1), breachedAt: T0 + 1n });
    expect(errorName(await fx2.send(OTHER, 'payout', fx2.payoutArgs(cid(1), T0 + 1n, future)))).toBe('BadBreachTime');
    const atExpiry = fx.sign({ id: cid(1), breachedAt: expiry });
    expect(errorName(await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), expiry, atExpiry)))).toBeUndefined();
  });

  it('pays more HBAR when the price halves, capped at the free balance', async () => {
    const fx = await issued(20_000_000_000n);
    await fx.setPrice(PRICE / 2n, T0);
    const sig = fx.sign({ id: cid(1), breachedAt: T0 });
    expect((await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, sig))).ok).toBe(true);
    expect(await fx.h.balanceOf(BEN)).toBe(10_000_000_000n);

    const capped = await issued(NEED);
    await capped.setPrice(PRICE / 2n, T0);
    const sig2 = capped.sign({ id: cid(1), breachedAt: T0 });
    const r = await capped.send(OTHER, 'payout', capped.payoutArgs(cid(1), T0, sig2));
    expect(events(r).find((e) => e.name === 'Paid')!.args[1]).toBe(NEED);
    expect(await capped.h.balanceOf(BEN)).toBe(NEED);
    expect(await capped.h.balanceOf(capped.vault)).toBe(0n);
    expect((await capped.read('covers', [cid(1)]))[3]).toBe(1n);
  });

  it('credits a beneficiary that refuses HBAR, keeps it out of free collateral, and lets it claim', async () => {
    const fx = await funded(NEED * 2n);
    const ref = await fx.h.deploy(OTHER, helpers['Refuser']!.bytecode);
    expect((await fx.send(UW, 'issue', [cid(1), ref, COVER, T0 + DAY])).ok).toBe(true);
    expect((await fx.send(UW, 'issue', [cid(2), BEN, COVER, T0 + DAY])).ok).toBe(true);
    const sig = fx.sign({ id: cid(1), breachedAt: T0 });
    const r = await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, sig));
    expect(errorName(r)).toBeUndefined();
    expect(events(r).map((e) => e.name)).toEqual(['Paid', 'Credited']);
    expect(await fx.h.balanceOf(ref)).toBe(0n);
    expect(await fx.h.balanceOf(fx.vault)).toBe(NEED * 2n);
    expect((await fx.read('owed', [ref]))[0]).toBe(5_000_000_000n);
    expect((await fx.read('totalOwed'))[0]).toBe(5_000_000_000n);
    expect((await fx.read('covers', [cid(1)]))[3]).toBe(2n);

    // balance 15e9, owed 5e9, required 7.5e9 -> free 2.5e9
    expect(errorName(await fx.send(UW, 'withdraw', [2_500_000_000n + 1n]))).toBe('InsufficientFree');
    expect((await fx.send(UW, 'withdraw', [2_500_000_000n])).ok).toBe(true);

    // the second payout at half price is capped at balance - owed, leaving the credit intact
    await fx.setPrice(PRICE / 2n, T0);
    const sig2 = fx.sign({ id: cid(2), breachedAt: T0 });
    const r2 = await fx.send(OTHER, 'payout', fx.payoutArgs(cid(2), T0, sig2));
    expect(events(r2).find((e) => e.name === 'Paid')!.args[1]).toBe(7_500_000_000n);
    expect(await fx.h.balanceOf(fx.vault)).toBe(5_000_000_000n);
    expect((await fx.read('covers', [cid(2)]))[3]).toBe(1n);

    expect(errorName(await fx.h.call(OTHER, ref, refIface().encodeFunctionData('claimFrom', [fx.vault]) as Hex))).toBeDefined();
    await fx.h.call(OTHER, ref, refIface().encodeFunctionData('setRefuse', [false]) as Hex);
    const c = await fx.h.call(OTHER, ref, refIface().encodeFunctionData('claimFrom', [fx.vault]) as Hex);
    expect(c.ok).toBe(true);
    expect(c.logs.map((l) => vaultIface.parseLog(l)?.name)).toEqual(['Claimed']);
    expect(await fx.h.balanceOf(ref)).toBe(5_000_000_000n);
    expect(await fx.h.balanceOf(fx.vault)).toBe(0n);
    expect((await fx.read('totalOwed'))[0]).toBe(0n);
    expect(errorName(await fx.send(OTHER, 'claim'))).toBe('NothingOwed');
  });

  it('a beneficiary re-entering payout during the push gets paid once', async () => {
    const fx = await funded(NEED * 2n);
    const re = await fx.h.deploy(OTHER, helpers['Reenterer']!.bytecode);
    expect((await fx.send(UW, 'issue', [cid(1), re, COVER, T0 + DAY])).ok).toBe(true);
    const sig = fx.sign({ id: cid(1), breachedAt: T0 });
    const payload = vaultIface.encodeFunctionData('payout', fx.payoutArgs(cid(1), T0, sig));
    await fx.h.call(OTHER, re, reIface().encodeFunctionData('arm', [fx.vault, payload]) as Hex);
    expect((await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, sig))).ok).toBe(true);
    expect(await fx.h.balanceOf(re)).toBe(5_000_000_000n);
    const flag = reIface().decodeFunctionResult('reentered', await fx.h.view(re, reIface().encodeFunctionData('reentered') as Hex));
    expect(flag[0]).toBe(false);
  });
});

describe('WarrantyVault: partial payout, lock, gas', () => {
  it('refuses a zero payout and leaves the cover live; pays part, then the remainder with the same signature', async () => {
    const fx = await issued(NEED);
    await fx.setPrice(PRICE / 2n, T0); // full value is now 100 HBAR, the vault holds 75
    const sig = fx.sign({ id: cid(1), breachedAt: T0 });
    const r1 = await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, sig));
    expect(events(r1).find((e) => e.name === 'Paid')!.args[1]).toBe(NEED);
    const c1 = await fx.read('covers', [cid(1)]);
    expect([c1[1], c1[3]]).toEqual([250_000_000n, 1n]); // $7.50 paid, $2.50 left, still live
    expect((await fx.read('totalCoverageUsdE8'))[0]).toBe(250_000_000n);

    expect(errorName(await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, sig)))).toBe('Undercollateralized');
    expect((await fx.read('covers', [cid(1)]))[3]).toBe(1n);

    expect((await fx.send(OTHER, 'deposit', [], 3_000_000_000n)).ok).toBe(true);
    const r2 = await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, sig));
    expect(events(r2).find((e) => e.name === 'Paid')!.args[1]).toBe(2_500_000_000n);
    expect((await fx.read('covers', [cid(1)]))[3]).toBe(2n);
    expect((await fx.read('totalCoverageUsdE8'))[0]).toBe(0n);
    expect(await fx.h.balanceOf(BEN)).toBe(10_000_000_000n);
    expect(errorName(await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, sig)))).toBe('NotLive');
  });

  it('rounds the USD consumed by a partial payout up', async () => {
    const fx = await issued(NEED + 1n);
    await fx.setPrice(PRICE / 2n, T0);
    const sig = fx.sign({ id: cid(1), breachedAt: T0 });
    expect((await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, sig))).ok).toBe(true);
    // paid 7_500_000_001 units at $0.10 = 750_000_000.1 usdE8 -> 750_000_001 consumed
    expect((await fx.read('covers', [cid(1)]))[1]).toBe(249_999_999n);
  });

  it('marks a cover paid when the remainder would be unpayable dust', async () => {
    const fx = await setup();
    await fx.setPrice(500_000_000n, T0); // $5: 10 usdE8 needs ceil(0.2 * 1.5 * 10) = 3 units
    expect((await fx.send(OTHER, 'deposit', [], 3n)).ok).toBe(true);
    expect((await fx.send(UW, 'issue', [cid(1), BEN, 10n, T0 + DAY])).ok).toBe(true);
    await fx.setPrice(250_000_000n, T0); // full value 4 units; 3 paid consume ceil(7.5) = 8, leaving 2 = 0.8 units
    const sig = fx.sign({ id: cid(1), breachedAt: T0 });
    expect((await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, sig))).ok).toBe(true);
    expect(await fx.h.balanceOf(BEN)).toBe(3n);
    expect((await fx.read('covers', [cid(1)]))[3]).toBe(2n);
    expect((await fx.read('totalCoverageUsdE8'))[0]).toBe(0n);
  });

  it('refuses a breach before the cover was issued', async () => {
    const fx = await funded(NEED);
    fx.h.setTime(T0 + 100n);
    expect((await fx.send(UW, 'issue', [cid(1), BEN, COVER, T0 + DAY])).ok).toBe(true);
    const early = fx.sign({ id: cid(1), breachedAt: T0 + 99n });
    expect(errorName(await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0 + 99n, early)))).toBe('BadBreachTime');
    const atIssue = fx.sign({ id: cid(1), breachedAt: T0 + 100n });
    expect((await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0 + 100n, atIssue))).ok).toBe(true);
  });

  it('the lock stops re-entry through a different live cover', async () => {
    const fx = await funded(NEED * 2n);
    const re = await fx.h.deploy(OTHER, helpers['Reenterer']!.bytecode);
    expect((await fx.send(UW, 'issue', [cid(1), re, COVER, T0 + DAY])).ok).toBe(true);
    expect((await fx.send(UW, 'issue', [cid(2), BEN, COVER, T0 + DAY])).ok).toBe(true);
    const sig2 = fx.sign({ id: cid(2), breachedAt: T0 });
    const inner = vaultIface.encodeFunctionData('payout', fx.payoutArgs(cid(2), T0, sig2));
    await fx.h.call(OTHER, re, reIface().encodeFunctionData('arm', [fx.vault, inner]) as Hex);
    const sig1 = fx.sign({ id: cid(1), breachedAt: T0 });
    expect((await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, sig1))).ok).toBe(true);
    const flag = reIface().decodeFunctionResult('reentered', await fx.h.view(re, reIface().encodeFunctionData('reentered') as Hex));
    expect(flag[0]).toBe(false);
    expect(await fx.h.balanceOf(BEN)).toBe(0n);
    expect((await fx.read('covers', [cid(2)]))[3]).toBe(1n);
    expect((await fx.send(OTHER, 'payout', fx.payoutArgs(cid(2), T0, sig2))).ok).toBe(true);
    expect(await fx.h.balanceOf(BEN)).toBe(5_000_000_000n);
  });

  it('a gas-burning beneficiary under a tight gas limit is credited, not lost', async () => {
    const fx = await funded(NEED);
    const burner = await fx.h.deploy(OTHER, helpers['Burner']!.bytecode);
    expect((await fx.send(UW, 'issue', [cid(1), burner, COVER, T0 + DAY])).ok).toBe(true);
    const sig = fx.sign({ id: cid(1), breachedAt: T0 });
    const r = await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, sig), 0n, 300_000n);
    expect(errorName(r)).toBeUndefined();
    expect(events(r).map((e) => e.name)).toEqual(['Paid', 'Credited']);
    expect((await fx.read('owed', [burner]))[0]).toBe(5_000_000_000n);
    expect(await fx.h.balanceOf(fx.vault)).toBe(NEED);
    expect((await fx.read('covers', [cid(1)]))[3]).toBe(2n);
  });
});

describe('WarrantyVault: claimFor', () => {
  it('a third party delivers a forced credit to a receiver that cannot claim; a failed push keeps the credit', async () => {
    const fx = await funded(NEED * 2n);
    const hungry = await fx.h.deploy(OTHER, helpers['GasHungry']!.bytecode);
    const ref = await fx.h.deploy(OTHER, helpers['Refuser']!.bytecode);
    expect((await fx.send(UW, 'issue', [cid(1), hungry, COVER, T0 + DAY])).ok).toBe(true);
    expect((await fx.send(UW, 'issue', [cid(2), ref, COVER, T0 + DAY])).ok).toBe(true);
    const sig1 = fx.sign({ id: cid(1), breachedAt: T0 });
    const forced = await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), T0, sig1), 0n, 300_000n);
    expect(events(forced).map((e) => e.name)).toEqual(['Paid', 'Credited']);
    expect((await fx.read('owed', [hungry]))[0]).toBe(5_000_000_000n);

    expect(errorName(await fx.send(OTHER, 'claimFor', [BEN]))).toBe('NothingOwed');
    const r = await fx.send(OTHER, 'claimFor', [hungry]);
    expect(errorName(r)).toBeUndefined();
    expect(events(r).map((e) => e.name)).toEqual(['Claimed']);
    expect(await fx.h.balanceOf(hungry)).toBe(5_000_000_000n);
    expect(await fx.h.balanceOf(OTHER)).toBe(10n ** 14n - NEED * 2n);
    expect((await fx.read('owed', [hungry]))[0]).toBe(0n);

    const sig2 = fx.sign({ id: cid(2), breachedAt: T0 });
    expect(events(await fx.send(OTHER, 'payout', fx.payoutArgs(cid(2), T0, sig2))).map((e) => e.name)).toEqual(['Paid', 'Credited']);
    expect(errorName(await fx.send(OTHER, 'claimFor', [ref]))).toBe('TransferFailed');
    expect((await fx.read('owed', [ref]))[0]).toBe(5_000_000_000n);
    expect((await fx.read('totalOwed'))[0]).toBe(5_000_000_000n);
  });
});

describe('WarrantyVault: withdraw and expire', () => {
  it('withdraw with no live cover works on a dead feed', async () => {
    const fx = await funded(1_000n);
    fx.h.setTime(T0 + 365n * DAY);
    expect((await fx.send(UW, 'withdraw', [400n])).ok).toBe(true);
    await fx.setPrice(0n, T0);
    expect((await fx.send(UW, 'withdraw', [600n])).ok).toBe(true);
    expect(await fx.h.balanceOf(fx.vault)).toBe(0n);
  });

  it('expire needs a fresh price during the first 30 days after expiry, then works on a dead feed', async () => {
    const fx = await issued(NEED);
    const expiry = T0 + 30n * DAY;
    fx.h.setTime(expiry + DAY + 1n); // feed last updated at T0: stale
    expect(errorName(await fx.send(OTHER, 'expire', [cid(1)]))).toBe('StalePrice');
    fx.h.setTime(expiry + 30n * DAY);
    expect(errorName(await fx.send(OTHER, 'expire', [cid(1)]))).toBe('StalePrice');
    fx.h.setTime(expiry + 30n * DAY + 1n);
    expect(events(await fx.send(OTHER, 'expire', [cid(1)])).map((e) => e.name)).toEqual(['Expired']);
    expect((await fx.send(UW, 'withdraw', [NEED])).ok).toBe(true);
  });

  it('withdraw cannot touch required collateral and is underwriter-only', async () => {
    const fx = await issued(NEED + 1_000n);
    expect(errorName(await fx.send(OTHER, 'withdraw', [1n]))).toBe('NotUnderwriter');
    expect(errorName(await fx.send(UW, 'withdraw', [1_001n]))).toBe('InsufficientFree');
    const before = await fx.h.balanceOf(UW);
    const r = await fx.send(UW, 'withdraw', [1_000n]);
    expect(events(r).map((e) => e.name)).toEqual(['Withdrawn']);
    expect(await fx.h.balanceOf(UW)).toBe(before + 1_000n);
    expect(await fx.h.balanceOf(fx.vault)).toBe(NEED);
  });

  it('expire waits a day past expiry, then frees the collateral', async () => {
    const fx = await issued(NEED);
    const expiry = T0 + 30n * DAY;
    fx.h.setTime(expiry + DAY);
    await fx.setPrice(PRICE, expiry + DAY);
    expect(errorName(await fx.send(OTHER, 'expire', [cid(1)]))).toBe('TooEarly');
    expect(errorName(await fx.send(UW, 'withdraw', [1n]))).toBe('InsufficientFree');
    fx.h.setTime(expiry + DAY + 1n);
    const r = await fx.send(OTHER, 'expire', [cid(1)]);
    expect(events(r).map((e) => e.name)).toEqual(['Expired']);
    expect((await fx.read('covers', [cid(1)]))[3]).toBe(3n);
    expect((await fx.read('required'))[0]).toBe(0n);
    expect(errorName(await fx.send(OTHER, 'expire', [cid(1)]))).toBe('NotLive');
    const sig = fx.sign({ id: cid(1), breachedAt: expiry });
    expect(errorName(await fx.send(OTHER, 'payout', fx.payoutArgs(cid(1), expiry, sig)))).toBe('NotLive');
    expect((await fx.send(UW, 'withdraw', [NEED])).ok).toBe(true);
  });
});

describe('WarrantyVault: artifact', () => {
  it('recompiling matches the committed artifact', () => {
    expect(artifactJson(vaultArtifact())).toBe(readFileSync(VAULT_ARTIFACT_PATH, 'utf8'));
  }, 60_000);
});
