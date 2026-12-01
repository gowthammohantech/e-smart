import { useEffect, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PINCODE_RE } from '@esmart/core/domain/ewayBill';
import { roadDistance } from '../../remote/reference';
import { useDebounced } from '../../components/useDebounced';

/**
 * The road distance between two PIN codes, as the e-way bill portal works it out, once both are six valid digits
 * and differ. `onDistance` gets each new answer, to prefill a distance field. Nothing when the server can't say
 * (the person types it).
 */
export function usePincodeDistance(fromPincode: string | undefined, toPincode: string | undefined, onDistance?: (km: number) => void) {
  const from = useDebounced((fromPincode ?? '').trim(), 400);
  const to = useDebounced((toPincode ?? '').trim(), 400);
  const ready = PINCODE_RE.test(from) && PINCODE_RE.test(to) && from !== to;
  const query = useQuery({
    queryKey: ['reference', 'distance', from, to],
    enabled: ready,
    queryFn: () => roadDistance(from, to),
    staleTime: Infinity,
    retry: false,
  });
  const km = ready ? (query.data ?? undefined) : undefined;
  // Each new pair's answer is handed over once: typing over it afterwards is the person's to keep.
  const handed = useRef<string | null>(null);
  const onDistanceRef = useRef(onDistance);
  useEffect(() => {
    onDistanceRef.current = onDistance;
  });
  useEffect(() => {
    const key = `${from}-${to}`;
    if (km === undefined || handed.current === key) return;
    handed.current = key;
    onDistanceRef.current?.(km);
  }, [km, from, to]);
  // Asked and no answer: the distance is the person's to type.
  const failed = ready && !query.isFetching && query.isSuccess && query.data === null;
  // Why nothing is asked yet: a PIN code missing or not six digits, or the same at both ends.
  const waiting: 'pins' | 'same' | undefined = ready ? undefined : PINCODE_RE.test(from) && from === to ? 'same' : 'pins';
  return { km, from, to, loading: ready && query.isFetching, failed, waiting };
}
