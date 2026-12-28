import {
  buildNumber,
  checkPattern,
  copyToNewYear,
  lockedChanges,
  nextSequence,
  nextYearText,
  numberScope,
  numberingYear,
  patternYear,
  samePattern,
  sequenceState,
  voucherTypeChoice,
} from '../branchNumbering';

const codes = (issues: { code: string }[]) => issues.map((i) => i.code);

describe('branch-wise numbering', () => {
  it('builds prefix + padded number + suffix, in capitals', () => {
    expect(buildNumber({ prefix: 'EBS/', digits: 4, suffix: '/26-27' }, 1)).toBe('EBS/0001/26-27');
    expect(buildNumber({ prefix: 'ebs/', digits: 4, suffix: '' }, 2)).toBe('EBS/0002');
    expect(buildNumber({ prefix: 'EBS/', digits: 4, suffix: '/26-27' }, 10000)).toBe('EBS/10000/26-27');
  });

  it('checks a pattern as GST reads it (NUM-01)', () => {
    expect(checkPattern({ prefix: 'EBS/', digits: 4, suffix: '/25-26' })).toEqual([]);
    expect(checkPattern({ prefix: 'EBS/', digits: 6, suffix: '/25-26' })).toEqual([]);
    expect(codes(checkPattern({ prefix: 'EBS/', digits: 7, suffix: '/25-26' }))).toEqual(['NUMBER_TOO_LONG']);
    expect(checkPattern({ prefix: 'CHENNAI/SI/', digits: 4, suffix: '/26-27' })[0].message).toBe('Number is 21 characters. GST allows only 16. Shorten the prefix, suffix or digits.');
    expect(codes(checkPattern({ prefix: '', digits: 4, suffix: '/26-27' }))).toEqual(['NUMBERING_START']);
    expect(codes(checkPattern({ prefix: '/EBS', digits: 4, suffix: '' }))).toEqual(['NUMBERING_START']);
    expect(codes(checkPattern({ prefix: 'EBS_', digits: 4, suffix: '' }))).toEqual(['NUMBERING_CHARACTER']);
    expect(codes(checkPattern({ prefix: 'EB S', digits: 4, suffix: '' }))).toEqual(['NUMBERING_CHARACTER']);
    expect(codes(checkPattern({ prefix: 'EBS/', digits: 0, suffix: '' }))).toEqual(['NUMBERING_DIGITS']);
    expect(checkPattern({ prefix: 'ebs/', digits: 4, suffix: '' })).toEqual([]);
  });

  it('refuses a Last No. Used that leaves no number', () => {
    expect(checkPattern({ prefix: 'EBS/', digits: 4, suffix: '' }, { lastNoUsed: 250 })).toEqual([]);
    expect(codes(checkPattern({ prefix: 'EBS/', digits: 4, suffix: '' }, { lastNoUsed: 9999 }))).toEqual(['NUMBERING_NONE_LEFT']);
  });

  it('counts on from Last No. Used, then from the last number given', () => {
    expect(nextSequence({ lastNoUsed: 250, lastIssued: null })).toBe(251);
    expect(nextSequence({ lastNoUsed: 250, lastIssued: 260 })).toBe(261);
  });

  it('warns on the last number and blocks after it (NUM-06)', () => {
    expect(sequenceState({ digits: 4 }, { lastNoUsed: 0, lastIssued: 9997 })).toBe('ok');
    expect(sequenceState({ digits: 4 }, { lastNoUsed: 0, lastIssued: 9998 })).toBe('last');
    expect(sequenceState({ digits: 4 }, { lastNoUsed: 0, lastIssued: 9999 })).toBe('full');
    expect(sequenceState({ digits: 5 }, { lastNoUsed: 0, lastIssued: 9999 })).toBe('ok');
  });

  it('sees two rows that give the same numbers', () => {
    expect(samePattern({ prefix: 'ebs/', digits: 4, suffix: '/26-27' }, { prefix: 'EBS/', digits: 4, suffix: '/26-27' })).toBe(true);
    expect(samePattern({ prefix: 'MDU/', digits: 4, suffix: '/26-27' }, { prefix: 'EBS/', digits: 4, suffix: '/26-27' })).toBe(false);
  });

  it('takes the year from the document date', () => {
    expect(numberingYear('2027-03-31')).toBe('2026-04-01');
    expect(numberingYear('2027-04-02')).toBe('2027-04-01');
    expect(numberScope('33abcde1234f1z5', '2026-04-01')).toBe('33ABCDE1234F1Z5:2026');
    expect(numberScope(null, '2026-04-01')).toBe('-:2026');
  });

  it('reads the year in a pattern', () => {
    expect(patternYear({ prefix: 'EBS/', suffix: '/26-27' }, '2026-04-01')).toBe('match');
    expect(patternYear({ prefix: 'EBS/', suffix: '/25-26' }, '2026-04-01')).toBe('mismatch');
    expect(patternYear({ prefix: 'EBS/', suffix: '' }, '2026-04-01')).toBe('none');
  });

  it('copies a row to the new year (NUM-09)', () => {
    expect(nextYearText('/25-26')).toBe('/26-27');
    expect(nextYearText('/2025-26')).toBe('/2026-27');
    expect(nextYearText('/2025-2026')).toBe('/2026-2027');
    expect(nextYearText('/99-00')).toBe('/00-01');
    const copy = copyToNewYear({ prefix: 'EBS/', digits: 4, suffix: '/25-26', yearStart: '2025-04-01' });
    expect(copy).toMatchObject({ prefix: 'EBS/', digits: 4, suffix: '/26-27', yearStart: '2026-04-01', lastNoUsed: 0, noYear: false });
    expect(copyToNewYear({ prefix: 'EBS/', digits: 4, suffix: '', yearStart: '2025-04-01' }).noYear).toBe(true);
  });

  it('fills the voucher type as NUM-03 says', () => {
    expect(voucherTypeChoice([])).toEqual({ mode: 'none', voucherTypeId: null });
    expect(voucherTypeChoice([{ voucherTypeId: 'dom', isDefault: false }])).toEqual({ mode: 'only', voucherTypeId: 'dom' });
    expect(voucherTypeChoice([{ voucherTypeId: 'dom', isDefault: true }, { voucherTypeId: 'exp', isDefault: false }])).toEqual({ mode: 'default', voucherTypeId: 'dom' });
    expect(voucherTypeChoice([{ voucherTypeId: 'dom', isDefault: false }, { voucherTypeId: 'exp', isDefault: false }])).toEqual({ mode: 'pick', voucherTypeId: null });
  });

  it('locks a row once it has given a number (NUM-07)', () => {
    const row = { prefix: 'EBS/', digits: 4, suffix: '/26-27', lastNoUsed: 0, yearStart: '2026-04-01', kind: 'invoice', voucherTypeId: 'dom' };
    expect(lockedChanges({ ...row, lastIssued: null }, { ...row, prefix: 'MDU/', lastNoUsed: 5, digits: 3 })).toEqual([]);
    const used = { ...row, lastIssued: 45 };
    expect(lockedChanges(used, { ...row, digits: 5 })).toEqual([]);
    expect(codes(lockedChanges(used, { ...row, prefix: 'MDU/' }))).toEqual(['NUMBERING_IN_USE']);
    expect(lockedChanges(used, { ...row, digits: 3 }).map((i) => i.field)).toEqual(['digits']);
    expect(lockedChanges(used, { ...row, lastNoUsed: 10 }).map((i) => i.field)).toEqual(['lastNoUsed']);
  });
});
