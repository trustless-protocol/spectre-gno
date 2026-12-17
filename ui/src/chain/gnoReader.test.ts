import { describe, expect, it } from 'vitest';
import { int64Of, ugnotOf } from './gnoReader';

// Answers as the devnet's abci_query returns them (decoded from base64).
describe('gno query answers', () => {
  it('reads ugnot from a bank balance', () => {
    expect(ugnotOf('"9999939954200ugnot"')).toBe(9_999_939_954_200n);
    expect(ugnotOf('"5foo,12ugnot"')).toBe(12n);
    expect(ugnotOf('""')).toBe(0n);
    expect(ugnotOf('"7xugnot"')).toBe(0n);
  });

  it('reads an int64 from qeval', () => {
    expect(int64Of('(2000 int64)')).toBe(2000n);
    expect(int64Of('(0 int64)\n')).toBe(0n);
  });

  it('refuses anything else instead of reading it as zero', () => {
    expect(() => ugnotOf('{"coins":1}')).toThrow('unexpected bank balance');
    expect(() => int64Of('("x" string)')).toThrow('unexpected qeval answer');
    expect(() => int64Of('')).toThrow('unexpected qeval answer');
  });
});
