// In-process EVM for contract tests: Cancun rules, chain id 296 (Hedera testnet), settable block time and balances.
// Nothing here talks to a network. Addresses are lowercase 0x hex; calldata and return data are 0x hex.
import { createCustomCommon, Hardfork, Mainnet } from '@ethereumjs/common';
import { createEVM, type EVM, type Log } from '@ethereumjs/evm';
import { bytesToHex, createAddressFromBigInt, createAddressFromString, createZeroAddress, hexToBytes } from '@ethereumjs/util';

export type Hex = `0x${string}`;

export interface CallResult {
  ok: boolean;
  returnData: Hex;
  logs: { address: Hex; topics: Hex[]; data: Hex }[];
  gasUsed: bigint;
  error?: string;
}

export interface EvmHarness {
  chainId: 296n;
  now(): bigint;
  setTime(seconds: bigint): void;
  setBalance(address: Hex, amount: bigint): Promise<void>;
  balanceOf(address: Hex): Promise<bigint>;
  /** Deploys `bytecode ++ args` from `from`; throws with the revert data when construction fails. */
  deploy(from: Hex, bytecode: Hex, args?: Hex, value?: bigint): Promise<Hex>;
  /** State-changing call; a revert is returned as `ok: false`, never thrown. */
  call(from: Hex, to: Hex, data: Hex, value?: bigint, gasLimit?: bigint): Promise<CallResult>;
  /** Read-only call; throws on revert. */
  view(to: Hex, data: Hex): Promise<Hex>;
}

const GAS_LIMIT = 30_000_000n;

/** A deterministic test address from a small number (0x...0001 style), never a real account. */
export function testAddress(n: number): Hex {
  return createAddressFromBigInt(BigInt(0x10000 + n)).toString() as Hex;
}

export async function evmHarness(start = 1_800_000_000n): Promise<EvmHarness> {
  const common = createCustomCommon({ chainId: 296 }, Mainnet, { hardfork: Hardfork.Cancun });
  const evm: EVM = await createEVM({ common });
  let time = start;
  let number = 1n;

  const block = () => ({
    header: {
      number: number,
      coinbase: createZeroAddress(),
      timestamp: time,
      difficulty: 0n,
      prevRandao: new Uint8Array(32),
      gasLimit: GAS_LIMIT,
      baseFeePerGas: 0n,
      getBlobGasPrice: () => 0n,
    },
  });

  const toResult = (r: Awaited<ReturnType<EVM['runCall']>>): CallResult => {
    const ex = r.execResult;
    const logs = (ex.logs ?? []).map((l: Log) => ({
      address: bytesToHex(l[0]) as Hex,
      topics: l[1].map((t) => bytesToHex(t) as Hex),
      data: bytesToHex(l[2]) as Hex,
    }));
    const out: CallResult = { ok: ex.exceptionError === undefined, returnData: bytesToHex(ex.returnValue) as Hex, logs, gasUsed: ex.executionGasUsed };
    if (ex.exceptionError !== undefined) out.error = ex.exceptionError.error;
    return out;
  };

  const harness: EvmHarness = {
    chainId: 296n,
    now: () => time,
    setTime(seconds) {
      if (seconds < time) throw new Error('block time cannot go backwards');
      time = seconds;
      number += 1n;
    },
    async setBalance(address, amount) {
      await evm.stateManager.modifyAccountFields(createAddressFromString(address), { balance: amount });
    },
    async balanceOf(address) {
      const acct = await evm.stateManager.getAccount(createAddressFromString(address));
      return acct?.balance ?? 0n;
    },
    async deploy(from, bytecode, args = '0x', value = 0n) {
      const caller = createAddressFromString(from);
      // Bumping the nonce gives distinct contract addresses for repeated deploys from one caller.
      const acct = await evm.stateManager.getAccount(caller);
      await evm.stateManager.modifyAccountFields(caller, { nonce: (acct?.nonce ?? 0n) + 1n });
      const r = await evm.runCall({
        caller, origin: caller, data: hexToBytes((bytecode + args.slice(2)) as Hex), value, gasLimit: GAS_LIMIT, gasPrice: 0n, block: block(),
      });
      const res = toResult(r);
      if (!res.ok || r.createdAddress === undefined) throw new Error(`deploy failed: ${res.error ?? 'no address'} ${res.returnData}`);
      return r.createdAddress.toString() as Hex;
    },
    async call(from, to, data, value = 0n, gasLimit = GAS_LIMIT) {
      const caller = createAddressFromString(from);
      const r = await evm.runCall({
        caller, origin: caller, to: createAddressFromString(to), data: hexToBytes(data), value, gasLimit, gasPrice: 0n, block: block(),
      });
      return toResult(r);
    },
    async view(to, data) {
      const r = await evm.runCall({
        caller: createZeroAddress(), to: createAddressFromString(to), data: hexToBytes(data), gasLimit: GAS_LIMIT, gasPrice: 0n, isStatic: true, block: block(),
      });
      const res = toResult(r);
      if (!res.ok) throw new Error(`view reverted: ${res.error ?? ''} ${res.returnData}`);
      return res.returnData;
    },
  };
  return harness;
}
