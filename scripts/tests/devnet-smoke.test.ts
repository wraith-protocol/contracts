import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  computeProgramHash,
  checkProgram,
  main,
  UPGRADEABLE_LOADER,
} from '../devnet-smoke.mjs';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function writeTempManifest(content) {
  const p = path.join(os.tmpdir(), 'wraith-devnet-smoke-test.json');
  fs.writeFileSync(p, content);
  return p;
}

describe('devnet-smoke.mjs', () => {
  // ─── Teardown: remove temporary manifest files created by tests ──
  afterEach(() => {
    fs.rmSync(path.join(os.tmpdir(), 'wraith-devnet-smoke-test.json'), { recursive: true, force: true });
  });

  // ─── Entry point: main() sends HTTP POST JSON-RPC and passes all checks ──
  it('should run main() with HTTP POST JSON-RPC requests and pass all checks', async () => {
    const elf = Buffer.from([0x01, 0x02, 0x03]);
    const elfBase64 = elf.toString('base64');
    const elfHash = computeProgramHash(elfBase64);
    const manifest = {
      contracts: [
        {
          name: 'wraith_announcer',
          id: 'programId111111111111111111111111111111',
          artifactHash: { value: '0x' + elfHash },
        },
      ],
    };
    const manifestPath = writeTempManifest(JSON.stringify(manifest));

    const programAcc = {
      value: {
        owner: UPGRADEABLE_LOADER,
        executable: true,
        data: {
          parsed: {
            info: {
              programData: 'PD11111111111111111111111111111111',
            },
          },
        },
      },
    };
    const programDataAcc = {
      value: {
        owner: UPGRADEABLE_LOADER,
        executable: true,
        data: {
          parsed: {
            info: {
              data: [elfBase64, null],
            },
          },
        },
      },
    };

    const fetchMock = vi.fn().mockImplementation(async (url, init) => {
      // Assert HTTP method is POST per Solana RPC convention.
      expect(init.method).toBe('POST');
      const body = JSON.parse(init.body);
      // Assert JSON-RPC method is present in the body.
      expect(body.method).toMatch(/getAccountInfo|getSignaturesForAddress/);
      if (body.method === 'getAccountInfo') {
        const addr = body.params?.[0];
        if (addr === 'programId111111111111111111111111111111') {
          return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result: programAcc }) };
        }
        return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result: programDataAcc }) };
      }
      // getSignaturesForAddress must return an array (empty allowed).
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result: [] }) };
    });

    vi.stubGlobal('fetch', fetchMock);
    try {
      await main(manifestPath);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetchMock).toHaveBeenCalled();
  });

  // ─── checkProgram: hash mismatch ──
  it('should throw DEPLOYED BYTECODE DOES NOT MATCH MANIFEST ARTIFACT HASH when hash differs', async () => {
    const manifest = { contracts: [{ name: 'test', id: '111', artifactHash: { value: '00000000000000000000000000000000' } }] };
    const manifestPath = writeTempManifest(JSON.stringify(manifest));

    const fakes = [
      {
        value: {
          owner: UPGRADEABLE_LOADER,
          executable: true,
          data: { parsed: { info: { programData: 'PD11111111111111111111111111111111' } } },
        },
      },
      {
        value: {
          owner: UPGRADEABLE_LOADER,
          executable: true,
          data: { parsed: { info: { data: ['otherELFbytes', null] } } },
        },
      },
    ];
    let callIndex = 0;
    const rpc = async (method) => {
      const resp = fakes[callIndex++];
      if (method === 'getSignaturesForAddress') return {};
      return resp;
    };
    await expect(
      checkProgram({ name: 'test', id: '111', artifactHash: { value: '00000000000000000000000000000000' } }, rpc)
    ).rejects.toThrow('DEPLOYED BYTECODE DOES NOT MATCH MANIFEST ARTIFACT HASH');
  });

  // ─── checkProgram: missing programData ──
  it('should throw MISSING or empty programData when programData missing', async () => {
    const manifest = { contracts: [{ name: 'test', id: '111', artifactHash: { value: '00000000000000000000000000000000' } }] };
    const manifestPath = writeTempManifest(JSON.stringify(manifest));

    const fakes = [
      { value: { owner: UPGRADEABLE_LOADER, executable: true, data: {} as any } },
      { value: { owner: UPGRADEABLE_LOADER, executable: true, data: {} as any } },
    ];
    let callIndex = 0;
    const rpc = async (method) => {
      const resp = fakes[callIndex++];
      if (method === 'getSignaturesForAddress') return {};
      return resp;
    };
    await expect(
      checkProgram({ name: 'test', id: '111', artifactHash: { value: '00000000000000000000000000000000' } }, rpc)
    ).rejects.toThrow('MISSING or empty programData');
  });

  // ─── checkProgram: safe-query failure ──
  it('should throw SAFE-READONLY QUERY failed with bounded diagnostics', async () => {
    const elf = Buffer.from([0x01, 0x02, 0x03]);
    const elfBase64 = elf.toString('base64');
    const elfHash = computeProgramHash(elfBase64);
    const manifest = {
      contracts: [
        {
          name: 'test',
          id: '111',
          artifactHash: { value: '0x' + elfHash },
        },
      ],
    };
    const manifestPath = writeTempManifest(JSON.stringify(manifest));

    const fakes = [
      {
        value: {
          owner: UPGRADEABLE_LOADER,
          executable: true,
          data: { parsed: { info: { programData: 'PD11111111111111111111111111111111' } } },
        },
      },
      {
        value: {
          owner: UPGRADEABLE_LOADER,
          executable: true,
          data: { parsed: { info: { data: [elfBase64, null] } } },
        },
      },
    ];
    let callIndex = 0;
    const rpc = async (method) => {
      const resp = fakes[callIndex++];
      if (method === 'getSignaturesForAddress') throw new Error('rate limited');
      return resp;
    };
    await expect(
      checkProgram({ name: 'test', id: '111', artifactHash: { value: '0x' + elfHash } }, rpc)
    ).rejects.toThrow('SAFE-READONLY QUERY (getSignaturesForAddress) failed: rate limited');
  });

  // ─── main(): malformed getSignaturesForAddress reply ──
  it('should throw when getSignaturesForAddress returns non-array result', async () => {
    const elf = Buffer.from([0x01, 0x02, 0x03]);
    const elfBase64 = elf.toString('base64');
    const elfHash = computeProgramHash(elfBase64);
    const manifest = {
      contracts: [
        {
          name: 'test',
          id: 'programId111111111111111111111111111111',
          artifactHash: { value: '0x' + elfHash },
        },
      ],
    };
    const manifestPath = writeTempManifest(JSON.stringify(manifest));

    const programAcc = {
      value: {
        owner: UPGRADEABLE_LOADER,
        executable: true,
        data: { parsed: { info: { programData: 'PD11111111111111111111111111111111' } } },
      },
    };
    const programDataAcc = {
      value: {
        owner: UPGRADEABLE_LOADER,
        executable: true,
        data: { parsed: { info: { data: [elfBase64, null] } } },
      },
    };

    const fetchMock = vi.fn().mockImplementation(async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === 'getAccountInfo') {
        const addr = body.params?.[0];
        return {
          ok: true,
          status: 200,
          json: async () => ({
            jsonrpc: '2.0',
            id: 1,
            result: addr === 'programId111111111111111111111111111111' ? programAcc : programDataAcc,
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result: null }) };
    });

    vi.stubGlobal('fetch', fetchMock);
    try {
      await expect(main(manifestPath)).rejects.toThrow('RPC getSignaturesForAddress malformed: result must be array');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
