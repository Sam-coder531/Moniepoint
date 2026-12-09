/**
 * money.ts — the ONLY place money arithmetic is allowed to live.
 *
 * INVARIANT: all monetary values are integer kobo (1 NGN = 100 kobo) as bigint.
 * Floating-point types are FORBIDDEN for balances and fees. The branded type
 * makes accidental `number` mixing a compile error.
 */

export type Kobo = bigint & { readonly __brand: 'Kobo' };

export const kobo = (n: bigint | number): Kobo => {
  if (typeof n === 'number') {
    if (!Number.isInteger(n)) {
      throw new Error(`money: kobo amount must be an integer, got ${n}`);
    }
    return BigInt(n) as Kobo;
  }
  return n as Kobo;
};

export const ZERO: Kobo = kobo(0n);

export const addKobo = (a: Kobo, b: Kobo): Kobo => kobo(a + b);
export const subKobo = (a: Kobo, b: Kobo): Kobo => kobo(a - b);
export const negKobo = (a: Kobo): Kobo => kobo(-a);

/** multiply by basis points: amount * bps / 10_000, rounded half-up, bigint math only */
export const applyBps = (amount: Kobo, bps: number | bigint): Kobo => {
  const b = typeof bps === 'bigint' ? bps : BigInt(bps);
  const prod = amount * b;
  const half = 5_000n;
  return kobo((prod + half) / 10_000n);
};

export const isNegative = (a: Kobo): boolean => a < 0n;

/** ₦ display formatting at the presentation edge only. */
export const formatNaira = (amount: Kobo): string => {
  const neg = amount < 0n;
  const abs = neg ? -amount : amount;
  const whole = abs / 100n;
  const frac = abs % 100n;
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}₦${grouped}.${frac.toString().padStart(2, '0')}`;
};

/** Parse "1234.56" style strings safely into kobo (input-side only). */
export const parseNairaToKobo = (value: string): Kobo => {
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!m) throw new Error(`money: cannot parse '${value}' as naira amount`);
  const [, sign, whole, frac = ''] = m;
  const k = BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0'));
  return kobo(sign === '-' ? -k : k);
};
