import type { Schema } from '@esmart/api-client';
import { changePct } from '@esmart/core/domain/dashboard';
import { formatDate, monthLabelNarrow } from '@esmart/core/lib/date';
import type { Translate } from '@esmart/core/labels';

type Grain = Schema<'DashboardPeriod'>['grain'];

/** A trend bucket's axis label: the day's number, the week's Monday, or the month. */
export function bucketLabel(key: string, grain: Grain): string {
  if (grain === 'month') return monthLabelNarrow(key);
  return formatDate(key, grain === 'day' ? 'd' : 'd MMM');
}

/** The period's name for a heading: "This month", or the dates of a custom one. */
export function periodTitle(tr: Translate, period: Schema<'DashboardPeriod'> | undefined): string {
  if (!period) return tr('reports:dash.period.month');
  if (period.range !== 'custom') return tr(`reports:dash.period.${period.range}`);
  return period.from === period.to ? formatDate(period.from) : `${formatDate(period.from, 'd MMM')} – ${formatDate(period.to)}`;
}

/** A tile's change against the period before, or undefined when the hub isn't comparing. */
export function delta(current: { minor: number } | number | undefined, previous: { minor: number } | number | undefined, inverse?: boolean) {
  if (current === undefined || previous === undefined) return undefined;
  const cur = typeof current === 'number' ? current : current.minor;
  const prev = typeof previous === 'number' ? previous : previous.minor;
  return { pct: changePct(cur, prev), inverse };
}

/** `MMYYYY` as "Oct 2026". */
export function gstPeriodLabel(period: string): string {
  return formatDate(`${period.slice(2)}-${period.slice(0, 2)}-01`, 'MMM yyyy');
}

/**
 * What a return in the filing calendar covers: "Oct 2026" for a month, "Oct – Dec 2026" for a quarter's
 * (CMP-08, and GSTR-1 and GSTR-3B under QRMP), "FY 2025-26" for GSTR-4's year, "Oct 2026" for TDS's month.
 */
export function filingPeriodLabel(d: { kind: string; period: string }, qrmp: boolean): string {
  if (d.kind === 'tds') return formatDate(`${d.period}-01`, 'MMM yyyy');
  const y = Number(d.period.slice(2));
  const m = Number(d.period.slice(0, 2));
  if (d.kind === 'gstr4') return `FY ${y - 1}-${String(y % 100).padStart(2, '0')}`;
  if (d.kind === 'cmp08' || (qrmp && (d.kind === 'gstr1' || d.kind === 'gstr3b'))) {
    const first = `${m <= 2 ? y - 1 : y}-${String(((m + 9) % 12) + 1).padStart(2, '0')}-01`;
    return `${formatDate(first, 'MMM')} – ${gstPeriodLabel(d.period)}`;
  }
  return gstPeriodLabel(d.period);
}
