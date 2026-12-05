// Compiles contracts/WarrantyVault.sol with the pinned solc (standard JSON, optimizer 200 runs, cancun) and writes
// contracts/out/WarrantyVault.json. `pnpm compile`. The output is deterministic, so a test recompiles and compares.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import solc from 'solc';

type Hex = `0x${string}`;

export interface Compiled { abi: unknown[]; bytecode: Hex; deployedBytecode: Hex }
export interface VaultArtifact extends Compiled {
  contractName: 'WarrantyVault';
  compiler: { version: string; settings: typeof SETTINGS };
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const VAULT_SOURCE_PATH = join(ROOT, 'contracts', 'WarrantyVault.sol');
export const VAULT_ARTIFACT_PATH = join(ROOT, 'contracts', 'out', 'WarrantyVault.json');
const SOLC_VERSION = '0.8.39';

const SETTINGS = {
  optimizer: { enabled: true, runs: 200 },
  evmVersion: 'cancun',
  outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } },
} as const;

interface SolcOutput {
  errors?: { severity: string; formattedMessage: string }[];
  contracts?: Record<string, Record<string, { abi: unknown[]; evm: { bytecode: { object: string }; deployedBytecode: { object: string } } }>>;
}

/** Compiles the given sources (file name -> text); returns every contract by name. Throws on any compiler error. */
export function compileSolidity(sources: Record<string, string>): Record<string, Compiled> {
  if (!solc.version().startsWith(`${SOLC_VERSION}+`)) throw new Error(`solc ${SOLC_VERSION} required, found ${solc.version()}`);
  const input = {
    language: 'Solidity',
    sources: Object.fromEntries(Object.entries(sources).map(([name, content]) => [name, { content }])),
    settings: SETTINGS,
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input))) as SolcOutput;
  const errors = (output.errors ?? []).filter((e) => e.severity === 'error');
  if (errors.length > 0) throw new Error(`solc failed:\n${errors.map((e) => e.formattedMessage).join('\n')}`);
  const out: Record<string, Compiled> = {};
  for (const file of Object.values(output.contracts ?? {})) {
    for (const [name, c] of Object.entries(file)) {
      out[name] = { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}`, deployedBytecode: `0x${c.evm.deployedBytecode.object}` };
    }
  }
  return out;
}

export function vaultArtifact(): VaultArtifact {
  const compiled = compileSolidity({ 'WarrantyVault.sol': readFileSync(VAULT_SOURCE_PATH, 'utf8') })['WarrantyVault'];
  if (compiled === undefined) throw new Error('WarrantyVault not found in compiler output');
  return { contractName: 'WarrantyVault', compiler: { version: solc.version(), settings: SETTINGS }, ...compiled };
}

export function artifactJson(a: VaultArtifact): string {
  return `${JSON.stringify(a, null, 2)}\n`;
}

if (import.meta.main) {
  const artifact = vaultArtifact();
  mkdirSync(dirname(VAULT_ARTIFACT_PATH), { recursive: true });
  writeFileSync(VAULT_ARTIFACT_PATH, artifactJson(artifact));
  console.log(`wrote ${VAULT_ARTIFACT_PATH} (${(artifact.deployedBytecode.length - 2) / 2} bytes runtime)`);
}
