import { afterEach, describe, expect, it } from 'vitest';
import { defaultPicks, plansFromFindings } from '../lib/findings';
import { parsePlans } from '../lib/run';
import { isAvailable, SOURCES } from '../lib/sources';
import { tally } from '../lib/kit';
import { reconcile } from '../lib/reconcile';
import type { Ctx } from '../lib/kit';
import { dataset, findings, isoDate, readExport, rowsByName, templateSheet } from './kit';
import { FILE_PROVIDERS, fileProviderFor } from './registry';
import type { FileProvider, ProviderFile } from './types';

/**
 * A provider that exists only here, "Acme Books", built the way a real one (Zoho, Tally…) would be: its own column
 * names, US dates (month first), a "Void" status of its own, and nothing outside this file but one line in the list
 * of providers. What it brings must go through the shared screens' logic and the shared reading exactly right.
 */
const enc = (text: string) => new TextEncoder().encode(text);
const csv = (name: string, text: string): ProviderFile => ({ name, data: enc(text) });

const acme: FileProvider = {
  id: 'zoho-books', // stands in for a real "coming soon" platform, to show it opens by the converter alone
  title: 'Acme Books',
  fileHint: 'The Contacts and Invoices exports from Acme Books, as .csv.',
  accept: '.csv',
  multiple: true,
  async convert(files, { businessName }) {
    const named = async (part: string) => {
      const file = files.find((f) => f.name.toLowerCase().includes(part));
      return file ? rowsByName((await readExport(file))[0]) : [];
    };
    const contacts = await named('contact');
    const invoices = await named('invoice');
    // Its columns, as ours.
    const contactRows = contacts.map((c) => [c['Customer Type'] === 'Vendor' ? 'Supplier' : 'Customer', c['Display Name'], c['GST Number'], c['Mobile']]);
    // Its own check: a void invoice is left out, and said so.
    const live = invoices.filter((i) => i['Invoice Status'] !== 'Void');
    const voided = new Set(invoices.filter((i) => i['Invoice Status'] === 'Void').map((i) => i['Invoice Number'])).size;
    const lineRows = live.map((i) => [i['Invoice Number'], isoDate(i['Invoice Date'], 'MDY') ?? i['Invoice Date'], i['Customer Name'], i['Item Name'], i['Quantity'], i['Item Price'], i['Tax %']]);
    const numbers = new Set(live.map((i) => i['Invoice Number'])).size;
    return findings('zoho-books', businessName, [
      dataset({ id: 'contacts', title: 'Contacts', entity: 'contacts', sheet: templateSheet('Contacts', ['Type', 'Name', 'GSTIN', 'Phone'], contactRows), count: contactRows.length }),
      dataset({ id: 'invoices', title: 'Sales invoices', entity: 'sales', sheet: templateSheet('Sales Invoices', ['Invoice No', 'Date', 'Customer', 'Item', 'Qty', 'Rate', 'GST %'], lineRows), count: numbers }),
    ], voided ? [{ label: 'Void invoices', count: voided, reason: 'They were voided in Acme Books, so they are not brought over.' }] : []);
  },
};

const exportFiles = [
  csv('Contacts.csv', 'Display Name,Customer Type,GST Number,Mobile\nSharma Traders,Business,27AABCV1234F1ZO,9876543210\nKumar Supplies,Vendor,,9123456780\n'),
  csv(
    'Invoices.csv',
    [
      'Invoice Number,Invoice Date,Customer Name,Item Name,Quantity,Item Price,Tax %,Invoice Status',
      'INV-001,03/04/2026,Sharma Traders,Steel rod,2,250,18,Sent',
      'INV-001,03/04/2026,Sharma Traders,Packing,1,50,18,Sent',
      'INV-002,12/31/2025,Sharma Traders,Steel rod,1,250,18,Paid',
      'INV-003,01/15/2026,Sharma Traders,Steel rod,5,250,18,Void',
    ].join('\n'),
  ),
];
const ctx: Ctx = { currency: 'INR', taxCategories: [{ id: 't18', rate: 18 }] as never, trackInventory: false, accounts: [], fiscalYearStartMonth: 4 };

afterEach(() => {
  delete FILE_PROVIDERS[acme.id];
});

describe('a new provider is added by its converter alone', () => {
  it('one line in the list of providers opens it: the list of sources is not edited', () => {
    const source = SOURCES.find((s) => s.id === acme.id)!;
    expect(isAvailable(source)).toBe(false);
    FILE_PROVIDERS[acme.id] = acme;
    expect(fileProviderFor(acme.id)).toBe(acme);
    expect(isAvailable(source)).toBe(true);
    // The sources that were available stay so; no other source changes.
    expect(SOURCES.filter((s) => s.id !== acme.id).map(isAvailable)).toEqual(SOURCES.filter((s) => s.id !== acme.id).map((s) => s.status === 'available'));
  });

  it('its files come out in our template format: its columns ours, its dates read its way, its own check applied and said', async () => {
    const found = await acme.convert(exportFiles, { businessName: 'Test Co' });
    expect(found.datasets.map((d) => [d.id, d.count])).toEqual([['contacts', 2], ['invoices', 2]]);
    expect(found.skipped).toEqual([{ label: 'Void invoices', count: 1, reason: 'They were voided in Acme Books, so they are not brought over.' }]);
    const sales = found.datasets[1].targets[0].sheet.rows;
    // 03/04/2026 written month first is the 4th of March, not the 3rd of April.
    expect(sales[1].slice(0, 2)).toEqual(['INV-001', '2026-03-04']);
    expect(sales.some((r) => r[0] === 'INV-003')).toBe(false);
  });

  it('then the shared reading takes it like any other source: records, dates, lines and the source count all right', async () => {
    const found = await acme.convert(exportFiles, { businessName: 'Test Co' });
    const plans = plansFromFindings(acme.title, found.datasets, defaultPicks(found.datasets), ctx);
    expect(plans.map((p) => [p.entity, p.sourceCount])).toEqual([['contacts', 2], ['sales', 2]]);
    const parsed = parsePlans(plans, { ctx } as never);
    const [contacts, sales] = parsed;
    expect(contacts?.errors).toEqual([]);
    expect(contacts?.records.map((r) => (r.value as { name: string; kind: string }).name)).toEqual(['Sharma Traders', 'Kumar Supplies']);
    expect((contacts?.records[1].value as { kind: string }).kind).toBe('supplier');
    expect(sales?.errors).toEqual([]);
    const invoices = sales!.records.map((r) => r.value as { number: string; date: string; lines: unknown[] });
    expect(invoices.map((i) => [i.number, i.date, i.lines.length])).toEqual([['INV-001', '2026-03-04', 2], ['INV-002', '2025-12-31', 1]]);
  });

  it('and reconciliation counts the source by what the converter brought', async () => {
    const found = await acme.convert(exportFiles, { businessName: 'Test Co' });
    const plans = plansFromFindings(acme.title, found.datasets, defaultPicks(found.datasets), ctx);
    const parsed = parsePlans(plans, { ctx } as never);
    const imported = plans.map((plan, i) => ({ plan, parsed: parsed[i]!, sent: tally(parsed[i]!.records.map((_, index) => ({ index, status: 'created' as const }))) }));
    const recheck = imported.map((r) => ({ ...r, sent: tally(r.sent.results.map((x) => ({ index: x.index, status: 'duplicate' as const }))) }));
    const recon = reconcile({ imported, recheck });
    expect(recon.rows.map((r) => [r.entity, r.source, r.sourceFrom, r.inSmart, r.difference])).toEqual([['contacts', 2, 'whenRead', 2, 0], ['sales', 2, 'whenRead', 2, 0]]);
  });
});

describe('what converters share', () => {
  it('reads a date in the order the platform writes it, and refuses one that is not a date', () => {
    expect(isoDate('03/04/2026', 'MDY')).toBe('2026-03-04');
    expect(isoDate('03/04/2026', 'DMY')).toBe('2026-04-03');
    expect(isoDate('2026-03-04', 'YMD')).toBe('2026-03-04');
    expect(isoDate('12/31/25', 'MDY')).toBe('2025-12-31');
    expect(isoDate('2026-03-04 10:30', 'YMD')).toBe('2026-03-04');
    expect(isoDate('31/02/2026', 'DMY')).toBeUndefined();
    expect(isoDate('13/31/2026', 'MDY')).toBeUndefined();
    expect(isoDate('yesterday', 'DMY')).toBeUndefined();
  });

  it('reads a CSV export the way a brought file is read, rows by column name', async () => {
    const [sheet] = await readExport(csv('Contacts.csv', '﻿Name , Phone\n Asha ,98\n\n'));
    expect(rowsByName(sheet)).toEqual([{ Name: 'Asha', Phone: '98' }]);
    await expect(readExport(csv('old.xls', 'x'))).rejects.toThrow(/old Excel/);
    await expect(readExport(csv('notes.pdf', 'x'))).rejects.toThrow(/not an Excel/);
  });
});
