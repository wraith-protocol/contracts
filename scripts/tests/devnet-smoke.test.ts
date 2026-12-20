import { describe, it, expect } from 'vitest';
import { 
  readManifest, 
  computeProgramHash, 
  checkProgram, 
  UPGRADEABLE_LOADER 
} from '../devnet-smoke.mjs';

// ─── Helpers ──────────────────────────────────────────────────────────────

function makeRpc(fakes: Map<string, unknown>) {
  return async (method: string, params: unknown[]) => {
    const fake = fakes.get(method);
    if (fake !== undefined) return fake;
    throw new Error(`unexpected RPC ${method}`);
  };
}

function contract(name: string, id: string, artifactHash: string) {
  return { name, id, artifactHash: { value: artifactHash } };
}

describe('devnet-smoke.mjs', () => {
  // ─── Positive: all checks pass ─────────────────────────────────────────
  it('should pass when all devnet checks succeed', async () => {
    const manifest = readManifest('deployments/solana/solana-devnet.json');

    // Use one contract (wraith_announcer) and mock its RPC.
    const fakeAcc = {
      value: {
        owner: UPGRADEABLE_LOADER,
        executable: true,
        data: {
          parsed: {
            info: {
              programData: Buffer.from([0x01, 0x02, 0x03]).toString('base64'), // 3‑byte ELF base64
            },
          },
        },
      },
    };

    // Mock the RPC to return the above account info, then a programData account with matching hash.
    // Compute expected hash from the fake ELF: sha256 of first 3 bytes (no trailing zeros).
    const elf = Buffer.from([0x01, 0x02, 0x03]);
    const expectedHash = crypto.createHash('sha256').update(elf.subarray(0, 3)).digest('hex');

    const fakes = new Map([
      [
        'getAccountInfo',
        async (_: string, _p: any) => fakeAcc,
      ],
      [
        'getAccountInfo',
        async (addr: string) => {
          // Second call for programData – return an account whose data bytes equal the ELF above.
          if (addr.includes('programData')) {
            return fakeAcc; // same shape; hash will match
          }
          throw new Error('unexpected address');
        },
      ],
      [
        'getSignaturesForAddress',
        async () => ({}), // success
      ],
    ]);

    const rpc = makeRpc(fakes);
    const c = contract('wraith_announcer', '9Ko7TuXHpLUH1ZsZWQEpeA9Tv7hX325ooWk5SD7Y9nuq', expectedHash);
    await expect(checkProgram(c, rpc)).resolves.toBe('wraith_announcer');
  });

  // ─── Negative: missing program ID ───────────────────────────────────────
  it('should throw when program account is missing', async () => {
    const fakes = new Map([
      ['getAccountInfo', async () => null],
      ['getSignaturesForAddress', async () => ({})],
    ]);
    const rpc = makeRpc(fakes);
    await expect(
      checkProgram(contract('x', '11111111111111111111111111111111'), makeRpc(fakes))
    ).rejects.toThrow('MISSING program ID');
  });

  // ─── Negative: replaced program (wrong owner) ──────────────────────────
  it('should throw when program has wrong owner', async () => {
    const fakes = new Map([
      ['getAccountInfo', async () => ({
        value: { owner: '11111111111111111111111111111111', executable: true, data: {} as any },
      })],
      ['getSignaturesForAddress', async () => ({})],
    ]);
    const rpc = makeRpc(fakes);
    await expect(
      checkProgram(contract('x', '11111111111111111111111111111111'), makeRpc(fakes))
    ).rejects.toThrow('PROGRAM REPLACED');
  });

  // ─── Negative: non‑executable program ──────────────────────────────────
  it('should throw when program is not executable', async () => {
    const fakes = new Map([
      ['getAccountInfo', async () => ({
        value: { owner: UPGRADEABLE_LOADER, executable: false, data: {} as any },
      })],
      ['getSignaturesForAddress', async () => ({})],
    ]);
    const rpc = makeRpc(fakes);
    await expect(
      checkProgram(contract('x', '9Ko7TuXHpLUH1ZsZWQEpeA9Tv7hX325ooWk5SD7Y9nuq'), makeRpc(fakes))
    ).rejects.toThrow('PROGRAM NOT EXECUTABLE');
  });

  // ─── Negative: hash mismatch ───────────────────────────────────────────
  it('should throw when deployed bytecode hash does not match manifest', async () => {
    const manifest = readManifest('deployments/solana/solana-devnet.json');
    const fakeAcc = {
      value: {
        owner: UPGRADEABLE_LOADER,
        executable: true,
        data: { parsed: { info: { programData: 'base64_elf_that_will_mismatch' } } },
      },
    };
    const fakes = new Map([
      ['getAccountInfo', async () => fakeAcc],
      ['getSignaturesForAddress', async () => ({})],
    ]);
    const rpc = makeRpc(fakes);
    await expect(
      checkProgram(
        contract(
          'wraith_announcer',
          '9Ko7TuXHpLUH1ZsZWQEpeA9Tv7hX325ooWk5SD7Y9nuq',
          '00000000000000000000000000000000' // intentionally wrong hash
        ),
        makeRpc(fakes)
      )
    ).rejects.toThrow('DEPLOYED BYTECODE DOES NOT MATCH MANIFEST ARTIFACT HASH');
  });

  // ─── Negative: safe‑read‑only query fails ───────────────────────────────
  it('should throw with bounded diagnostics when safe‑read‑only query fails', async () => {
    const fakes = new Map([
      ['getAccountInfo', async () => ({
        value: {
          owner: UPGRADEABLE_LOADER,
          executable: true,
          data: { parsed: { info: { programData: Buffer.alloc(32).toString('base64') } } },
        },
      })],
      [
        'getSignaturesForAddress',
        async () => {
          throw new Error('rate limited');
        },
      ],
    ]);
    const rpc = makeRpc(fakes);
    await expect(
      checkProgram(
        contract('x', '9Ko7TuXHpLUH1ZsZWQEpeA9Tv7hX325ooWk5SD7Y9nuq'),
        makeRpc(fakes)
      )
    ).rejects.toThrow('SAFE-READONLY QUERY (getSignaturesForAddress) failed: rate limited');
  });

});
