import { describe, it, expect, vi } from 'vitest';
import { readManifest, computeProgramHash, checkProgram, main, UPGRADEABLE_LOADER } from '../devnet-smoke.mjs';
import * as fs from 'node:fs';
import * as path from 'node:path';

const tmpDir = path.resolve(process.cwd(), 'scripts/tests');
function writeTempManifest(content) {
  const p = path.join(tmpDir, '.tmp_manifest.json');
  fs.writeFileSync(p, content);
  return p;
}

function makeRpcCalls(responses) {
  // responses: [firstCallResult (program account), secondCallResult (ProgramData account)]
  let callIndex = 0;
  return async (method, params) => {
    const resp = responses[callIndex++];
    return resp ?? { value: null };
  };
}

describe('devnet-smoke.mjs', () => {
  // ─── main() entry-point test: entry runs without throwing when fetch stubbed ──
  it('should run main() without throwing when fetch is stubbed and RPC calls succeed', async () => {
    const manifestJson = JSON.stringify({
      chain: 'solana',
      network: 'devnet',
      contracts: [
        {
          name: 'wraith_announcer',
          id: '9Ko7TuXHpLUH1ZsZWQEpeA9Tv7hX325ooWk5SD7Y9nuq',
          artifactHash: { value: '00000000000000000000000000000000' },
          solana: { programData: null, upgradeAuthority: null }
        }
      ]
    });
    const manifestPath = writeTempManifest(manifestJson);
    const firstResp = {
      value: {
        owner: UPGRADEABLE_LOADER,
        executable: true,
        data: {
          parsed: {
            info: {
              programData: 'PD11111111111111111111111111111111', // placeholder address
            },
          },
        },
      },
    };
    const secondResp = {
      value: {
        owner: UPGRADEABLE_LOADER,
        executable: true,
        data: {
          parsed: {
            info: {
              data: ['base64elfbytes', null],
            },
          },
        },
      },
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        jsonrpc: '2.0',
        id: 1,
        result: null,
      }),
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      await main(manifestPath);
    } finally {
      vi.restoreAllMocks();
    }
    expect(fetchMock).toHaveBeenCalled();
    expect(fs.existsSync(manifestPath)).toBe(false); // cleanup or keep; not critical
  });

  // ─── checkProgram: first getAccountInfo (program account) success ──
  it('should pass when first RPC returns valid program account', async () => {
    const fakes = [
      // first getAccountInfo (program)
      {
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
      },
      // second getAccountInfo (ProgramData address)
      {
        value: {
          owner: UPGRADEABLE_LOADER,
          executable: true,
          data: {
            parsed: {
              info: {
                data: ['base64ELFwithtrailingzeros', null],
              },
            },
          },
        },
      },
    ];
    const rpc = makeRpcCalls(fakes);
    const contract = { name: 'test', id: 'programId', artifactHash: { value: computeProgramHash('base64ELFwithtrailingzeros').replace('0x', '').toLowerCase() } };
    await expect(checkProgram(contract, rpc)).resolves.toBe('test');
  });

  // ─── checkProgram: hash mismatch ──
  it('should throw DEPLOYED BYTECODE DOES NOT MATCH MANIFEST ARTIFACT HASH when hash differs', async () => {
    const fakes = [
      {
        value: {
          owner: UPGRADEABLE_LOADER,
          executable: true,
          data: {
            parsed: {
              info: { programData: 'PD11111111111111111111111111111111' },
            },
          },
        },
      },
      {
        value: {
          owner: UPGRADEABLE_LOADER,
          executable: true,
          data: {
            parsed: {
              info: { data: ['otherELFbytes', null] },
            },
          },
        },
      },
    ];
    const rpc = makeRpcCalls(fakes);
    const contract = { name: 'test', id: 'programId', artifactHash: { value: '00000000000000000000000000000000' } };
    await expect(checkProgram(contract, rpc)).rejects.toThrow('DEPLOYED BYTECODE DOES NOT MATCH MANIFEST ARTIFACT HASH');
  });

  // ─── checkProgram: ProgramData not owned by upgradeable loader ──
  it('should throw when programData not owned by upgradeable loader', async () => {
    const fakes = [
      {
        value: {
          owner: UPGRADEABLE_LOADER,
          executable: true,
          data: {
            parsed: { info: { programData: 'PD11111111111111111111111111111111' } },
          },
        },
      },
      {
        value: {
          owner: '11111111111111111111111111111111',
          executable: true,
          data: { parsed: { info: { data: ['elf', null] } } },
        },
      },
    ];
    const rpc = makeRpcCalls(fakes);
    const contract = { name: 'test', id: 'programId', artifactHash: { value: '00000000000000000000000000000000' } };
    await expect(checkProgram(contract, rpc)).rejects.toThrow('programData not owned by upgradeable loader');
  });

  // ─── checkProgram: program account missing ──
  it('should throw MISSING program ID when first getAccountInfo returns null', async () => {
    const fakes = [
      null,
      {
        value: {
          owner: UPGRADEABLE_LOADER,
          executable: true,
          data: { parsed: { info: { data: ['elf', null] } } },
        },
      },
    ];
    const rpc = makeRpcCalls(fakes);
    const contract = { name: 'test', id: 'programId', artifactHash: { value: '00000000000000000000000000000000' } };
    await expect(checkProgram(contract, rpc)).rejects.toThrow('MISSING program ID');
  });

  // ─── checkProgram: executable false ──
  it('should throw PROGRAM NOT EXECUTABLE when executable=false', async () => {
    const fakes = [
      {
        value: {
          owner: UPGRADEABLE_LOADER,
          executable: false,
          data: { parsed: { info: { programData: 'PD11111111111111111111111111111111' } } },
        },
      },
      {
        value: {
          owner: UPGRADEABLE_LOADER,
          executable: true,
          data: { parsed: { info: { data: ['elf', null] } } },
        },
      },
    ];
    const rpc = makeRpcCalls(fakes);
    const contract = { name: 'test', id: 'programId', artifactHash: { value: '00000000000000000000000000000000' } };
    await expect(checkProgram(contract, rpc)).rejects.toThrow('PROGRAM NOT EXECUTABLE');
  });

  // ─── checkProgram: safe-query failure with bounded diagnostics ──
  it('should throw SAFE-READONLY QUERY failed with bounded diagnostics', async () => {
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
          data: { parsed: { info: { data: ['elf', null] } } },
        },
      },
    ];
    const rpc = makeRpcCalls(fakes);
    // Override second rpc getSignaturesForAddress
    let callIndex = 0;
    const rpc2 = async (method, params) => {
      const resp = fakes[callIndex++];
      if (method === 'getSignaturesForAddress') throw new Error('rate limited');
      return resp[method === 'getAccountInfo' ? 0 : 1];
    };
    const contract = { name: 'test', id: 'programId', artifactHash: { value: computeProgramHash('elf') } };
    await expect(checkProgram(contract, rpc2)).rejects.toThrow('SAFE-READONLY QUERY (getSignaturesForAddress) failed: rate limited');
  });

});
