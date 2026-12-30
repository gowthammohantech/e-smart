import { describe, expect, it } from 'vitest';
import { findParty, type PartyRef } from './lookups';

/** Finding a row's contact is looked up from an index now, made once per list; the answers must be what a search from the top gave. */
const parties: PartyRef[] = [
  { id: 'a', name: 'Sharma Traders', taxId: '27AABCV1234F1ZO', kind: 'customer' },
  { id: 'b', name: 'Kumar Supplies', kind: 'supplier' },
  { id: 'c', name: '  kumar supplies ', kind: 'customer' },
  { id: 'd', name: 'Second With Same GSTIN', taxId: '27aabcv1234f1zo', kind: 'customer' },
  { id: 'e', name: 'Anand', taxId: '29AABCG4321K1ZM', kind: 'customer' },
];

describe('finding the contact a row names', () => {
  it('a GSTIN wins, and the first contact with it is the one', () => {
    expect(findParty(parties, 'whatever', '27AABCV1234F1ZO').party?.id).toBe('a');
    expect(findParty(parties, 'Anand', ' 29aabcg4321k1zm ').party?.id).toBe('e');
  });
  it('a name matches without case or spaces; one that two contacts share says so', () => {
    expect(findParty(parties, 'SHARMA TRADERS').party?.id).toBe('a');
    expect(findParty(parties, 'Kumar Supplies')).toEqual({ problem: 'More than one contact is called Kumar Supplies. Add the GSTIN column to tell them apart' });
    expect(findParty(parties, 'Nobody')).toEqual({ problem: 'No contact called Nobody' });
    expect(findParty(parties, '  ')).toEqual({ problem: 'No customer or supplier named' });
  });
  it('a GSTIN no contact has falls back to the name', () => {
    expect(findParty(parties, 'Anand', '33AAAAA0000A1Z5').party?.id).toBe('e');
  });
  it('a list read again is indexed again', () => {
    const fresh = [...parties, { id: 'f', name: 'New One', kind: 'customer' }];
    expect(findParty(fresh, 'new one').party?.id).toBe('f');
    expect(findParty(parties, 'new one').problem).toMatch(/No contact/);
  });
});
