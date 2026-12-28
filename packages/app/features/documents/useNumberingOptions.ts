import { useEffect, useState } from 'react';
import type { Schema } from '@esmart/api-contract';
import { api } from '../../remote/api';

export type NumberingOptions = Schema<'NumberingOptions'>;
type Kind = NonNullable<Schema<'NumberingRow'>['kind']>;

/**
 * With branch-wise numbering: the voucher types a new document's branch numbers it from in its date's
 * year, the one to fill, and the number each would give next (nothing is used up). Null while it
 * loads, when it is off, or offline: the server then fills the only or default voucher type on sync.
 */
export function useNumberingOptions(args: { companyId: string; branchId?: string; kind: Kind | null; date: string; enabled: boolean }): NumberingOptions | null {
  const { companyId, branchId, kind, date, enabled } = args;
  const key = enabled && companyId && branchId && kind ? `${companyId}|${branchId}|${kind}|${date}` : null;
  const [result, setResult] = useState<{ key: string; data: NumberingOptions | null } | null>(null);
  useEffect(() => {
    if (!key || !branchId || !kind) return;
    let live = true;
    api.GET('/companies/{companyId}/numbering-options', { params: { path: { companyId }, query: { branchId, kind, date } } }).then(
      ({ data }) => live && setResult({ key, data: data ?? null }),
      () => live && setResult({ key, data: null }),
    );
    return () => {
      live = false;
    };
  }, [key, companyId, branchId, kind, date]);
  return key && result?.key === key ? result.data : null;
}
