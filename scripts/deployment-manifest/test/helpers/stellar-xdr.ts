import { STRKEY_ACCOUNT, STRKEY_CONTRACT, decodeStrkey } from '../../src/ids.js';

/** XDR encoders for building contract instance entries in tests. */
export const u32 = (n: number) => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
const opaque = (bytes: Uint8Array) => [
  ...u32(bytes.length),
  ...bytes,
  ...new Array((4 - (bytes.length % 4)) % 4).fill(0),
];
const xSymbol = (s: string) => [...u32(15), ...opaque(new TextEncoder().encode(s))];
export const xKey = (variant: string) => [...u32(16), ...u32(1), ...u32(1), ...xSymbol(variant)];
export const xContract = (id: string) => [
  ...u32(18),
  ...u32(1),
  ...decodeStrkey(id, STRKEY_CONTRACT),
];
export const xAccount = (id: string) => [
  ...u32(18),
  ...u32(0),
  ...u32(0),
  ...decodeStrkey(id, STRKEY_ACCOUNT),
];
