import { useMemo } from 'react';
import type { Warehouse } from '@esmart/core/types';
import { usableBy } from '@esmart/core/domain/warehouses';
import { useHasModule, useWarehouses } from '../../store/selectors';

export type TransferPlaces = { choices: Warehouse[]; defaultOut: string | null; defaultIn: string | null };

/**
 * The warehouses a branch can move stock between: active, its own or shared with it, never TRANSIT,
 * which only the transfer itself uses (WH-06). Empty without the inventory module: the server then
 * takes the branch's own default.
 */
export function useTransferPlaces(branchId: string): TransferPlaces {
  const on = useHasModule('inventory');
  const warehouses = useWarehouses({ activeOnly: true });
  return useMemo(() => {
    if (!on || !branchId) return { choices: [], defaultOut: null, defaultIn: null };
    const links = warehouses.flatMap((w) => w.branches.map((b) => ({ warehouseId: w.id, ...b })));
    const choices = usableBy(warehouses, links, branchId).filter((w) => w.type !== 'transit');
    const ticked = (flag: 'receiving' | 'delivery') => choices.find((w) => links.some((l) => l.warehouseId === w.id && l.branchId === branchId && l[flag]))?.id ?? choices[0]?.id ?? null;
    return { choices, defaultOut: ticked('delivery'), defaultIn: ticked('receiving') };
  }, [on, branchId, warehouses]);
}

/** The warehouse a transfer end uses: the one picked while the branch still offers it, else the default. */
export function placeOf(places: TransferPlaces, picked: string, incoming: boolean, avoid?: string | null): string | null {
  if (picked && places.choices.some((w) => w.id === picked)) return picked;
  const fallback = incoming ? places.defaultIn : places.defaultOut;
  // Within one branch the other end defaults to a different warehouse, not the one stock leaves.
  if (avoid && fallback === avoid) return places.choices.find((w) => w.id !== avoid)?.id ?? fallback;
  return fallback;
}
