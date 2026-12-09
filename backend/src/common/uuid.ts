/**
 * deterministicUuid — derive a stable RFC-4122-shaped (v4-like) UUID from any
 * string. Used for idempotency keys that must be derived from business
 * references (e.g. "settle:<transferId>", "collection:<providerRef>") so
 * replays always map to the SAME journal without storing a mapping table.
 */
export function deterministicUuid(namespace: string): string {
  // FNV-1a-derived 32-bit lanes → 128 bits of hex.
  const lanes = [0x811c9dc5, 0x01000193, 0x85ebca6b, 0xc2b2ae35];
  for (let i = 0; i < namespace.length; i++) {
    const c = namespace.charCodeAt(i);
    for (let k = 0; k < 4; k++) {
      lanes[k] = Math.imul(lanes[k] ^ c, k % 2 === 0 ? 0x85ebca6b : 0x01000193) >>> 0;
    }
  }
  const hex = lanes.map((n) => n.toString(16).padStart(8, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
