import { parseDelimited, readWorkbook, withoutTitleRows, type Sheet } from '../lib/sheets';
import type { Dataset, Findings } from '../lib/connect';
import type { ProviderFile } from './types';

/**
 * What every converter needs, so each is only about its own platform: reading a file the way the rest of the app
 * does, rows by their column names, dates in the order the platform writes them, and datasets in the shape the
 * "what we found" screen and the import take.
 */

/** A spreadsheet or CSV export, read into sheets the same way a file the person brings is read (`readFile`). */
export async function readExport(file: ProviderFile): Promise<Sheet[]> {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.csv') || lower.endsWith('.txt')) {
    const rows = withoutTitleRows(parseDelimited(new TextDecoder('utf-8').decode(file.data)).filter((r) => r.some((c) => c.trim() !== '')));
    if (!rows.length) throw new Error(`${file.name} is empty.`);
    return [{ name: file.name.replace(/\.[^.]+$/, ''), rows }];
  }
  if (lower.endsWith('.xls')) throw new Error(`${file.name} is an old Excel (.xls) file. Open it in Excel, choose Save As → Excel Workbook (.xlsx), then pick that file.`);
  if (!lower.endsWith('.xlsx')) throw new Error(`${file.name} is not an Excel (.xlsx) or CSV (.csv) file.`);
  return readWorkbook(file.data);
}

/** A sheet's rows by column name (as the header writes it, trimmed), for a converter to pick its columns by name. */
export function rowsByName(sheet: Sheet): Record<string, string>[] {
  const header = (sheet.rows[0] ?? []).map((h) => h.trim());
  return sheet.rows.slice(1).map((row) => Object.fromEntries(header.map((h, i) => [h, (row[i] ?? '').trim()])));
}

/**
 * A date as the platform writes it, as YYYY-MM-DD, which our template reads one way only. `order` is the platform's
 * own: a US export writes 03/04/2026 for the 4th of March, which our day-first reading would take as the 3rd of April.
 * Undefined when it is not a date.
 */
export function isoDate(raw: string, order: 'DMY' | 'MDY' | 'YMD'): string | undefined {
  const v = raw.trim().split(/[ T]/)[0];
  const parts = v.split(/[-/.]/).map((p) => p.trim());
  if (parts.length !== 3 || parts.some((p) => !/^\d+$/.test(p))) return undefined;
  const [a, b, c] = parts.map(Number);
  const [y, m, d] = order === 'YMD' ? [a, b, c] : order === 'MDY' ? [c, a, b] : [c, b, a];
  const year = y < 100 ? 2000 + y : y;
  const date = new Date(Date.UTC(year, m - 1, d));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return undefined;
  return `${String(year).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** A sheet in our template format: the template's header, then one row each. */
export const templateSheet = (name: string, header: string[], rows: string[][]): Sheet => ({ name, rows: [header, ...rows] });

/**
 * One kind of record found in the platform's files, ready to bring: `count` records of it (not rows: an invoice of
 * three lines is one), laid out as `sheet` for the Migrator's `entity`.
 */
export function dataset(d: { id: string; title: string; blurb?: string; entity: Dataset['targets'][number]['entity']; label?: string; sheet: Sheet; count: number }): Dataset {
  const header = d.sheet.rows[0] ?? [];
  const shown = Math.min(header.length, 5);
  return {
    id: d.id,
    title: d.title,
    ...(d.blurb && { blurb: d.blurb }),
    count: d.count,
    preview: { columns: header.slice(0, shown), rows: d.sheet.rows.slice(1, 201).map((r) => r.slice(0, shown)) },
    access: { state: 'available' },
    targets: [{ entity: d.entity, label: d.label ?? d.title, sheet: d.sheet }],
  };
}

/** What a converter returns: the datasets found, and what was left out of the files, with why. */
export const findings = (source: string, business: string, datasets: Dataset[], skipped: Findings['skipped'] = []): Findings => ({ source, business, datasets, skipped });
