import type { Party } from '@esmart/core/types';
import { normalizeGstin } from '@esmart/core/domain/gstin';
import { usePartySearch } from '../../remote/queries';
import { matchParty } from './matchParty';

/**
 * `matchParty` over what the server finds for the scanned GSTIN and name: the
 * device no longer holds every contact. `loading` until both searches answer.
 */
export function useScannedParty(kind: 'customer' | 'supplier', by: { gstin?: string; name?: string }, enabled: boolean) {
  const byGstin = enabled && !!by.gstin;
  const byName = enabled && !!by.name?.trim();
  const gstin = usePartySearch(kind, by.gstin ? normalizeGstin(by.gstin) : '', byGstin, 'active');
  const name = usePartySearch(kind, by.name?.trim().split(/\s+/).slice(0, 2).join(' ') ?? '', byName, 'active');
  const found = [...(gstin.data ?? []), ...(name.data ?? [])] as unknown as Party[];
  // Only a search this hook runs: an idle one shares its query with the form's own supplier picker
  // (the same empty search), and its loading then swapped the whole form for the loader.
  return { id: enabled ? matchParty(found, by) : undefined, loading: (byGstin && gstin.isLoading) || (byName && name.isLoading) };
}
