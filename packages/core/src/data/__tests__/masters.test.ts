import { LEGACY_UNITS, UNITS, UNIT_QUANTITY_TYPES, qtyWithUnit, unitDecimals, unitLabel, unitShortName, unitsFor } from '../masters';
import { partyTcsSection } from '../tcsSections';

describe('units', () => {
  it('offers GST\'s 44 unit codes, for goods and services alike', () => {
    expect(UNITS).toHaveLength(44);
    expect(new Set(UNITS.map((u) => u.code)).size).toBe(44);
    expect(UNITS.every((u) => /^[A-Z]{3}$/.test(u.code))).toBe(true);
    expect(unitsFor('goods')).toEqual(UNITS);
    expect(unitsFor('service')).toEqual(UNITS);
    // The older units stay readable on what was saved with them, but aren't offered.
    expect(UNITS.some((u) => LEGACY_UNITS.some((l) => l.code === u.code))).toBe(false);
  });

  it('groups every unit but Others by what it measures', () => {
    expect(UNITS.filter((u) => !u.quantityType).map((u) => u.code)).toEqual(['OTH']);
    expect(UNITS.every((u) => !u.quantityType || UNIT_QUANTITY_TYPES.includes(u.quantityType))).toBe(true);
    expect(UNITS.filter((u) => u.quantityType === 'weight').map((u) => u.code)).toEqual(['GMS', 'KGS', 'MTS', 'QTL', 'TON']);
  });

  it('gives every unit a short name to print quantities with', () => {
    expect(UNITS.every((u) => !!u.shortName)).toBe(true);
    expect(unitShortName('NOS')).toBe('Nos');
    expect(unitShortName('kgs')).toBe('Kgs');
    expect(unitShortName('kg')).toBe('Kg');
    expect(qtyWithUnit(5, 'NOS')).toBe('5 Nos');
    expect(qtyWithUnit(2, 'DOZ')).toBe('2 Doz');
    expect(unitLabel('PCS')).toBe('Pieces (Pcs)');
    expect(unitLabel('LTR')).toBe('Litre (Ltr)');
    // A unit we don't know prints as its code; none prints the bare number.
    expect(qtyWithUnit(2, 'XYZ')).toBe('2 XYZ');
    expect(qtyWithUnit(2, undefined)).toBe('2');
  });

  it('counts whole numbers and weighs in three decimals', () => {
    expect(unitDecimals('PCS')).toBe(0);
    expect(unitDecimals('KGS')).toBe(3);
    expect(unitDecimals('KG')).toBe(3);
    expect(unitDecimals('SQF')).toBe(2);
  });
});

describe('a customer\'s TCS section', () => {
  it('applies only while TCS is on and the section is known', () => {
    expect(partyTcsSection({ tcsApplicable: true, tcsSection: 'scrap' })).toBe('scrap');
    expect(partyTcsSection({ tcsApplicable: false, tcsSection: 'scrap' })).toBeUndefined();
    expect(partyTcsSection({ tcsApplicable: true, tcsSection: 'bogus' })).toBeUndefined();
    expect(partyTcsSection(undefined)).toBeUndefined();
  });
});
