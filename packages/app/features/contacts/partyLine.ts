/** What a picker needs of a customer or supplier, as the store and the server's list both have it. */
type PartyLike = { displayName?: string | null; taxId?: string | null; phone?: string | null };

/**
 * The line under a customer's or supplier's name in every picker, as the invoice's has it: the
 * display name, GSTIN and phone. A picker's sheet searches this line too, so a GSTIN typed in the
 * search box finds the party in a list filtered on the device as well as one the server searches.
 * `lead` goes first, e.g. Customer or Supplier where a picker lists both.
 */
export function partyLine(p: PartyLike, ...lead: (string | undefined)[]): string {
  return [...lead, p.displayName, p.taxId, p.phone].filter(Boolean).join(' · ');
}
