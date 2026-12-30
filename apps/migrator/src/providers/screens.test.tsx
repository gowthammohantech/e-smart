// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FindingsScreen } from '../screens/FindingsScreen';
import { ProviderFileScreen } from '../screens/ProviderFileScreen';
import { dataset, findings, templateSheet } from './kit';
import type { FileProvider } from './types';
import type { Business, SheetPlan } from '../types';

/**
 * The "what we found" screen now asks whoever shows it for the data. For Elixir Books it must read exactly as it did;
 * for a file provider it shows that provider's files; and the new upload step hands the files over as they are.
 */
afterEach(cleanup);

const business = { id: 'cmp_1', name: 'Test Co', ctx: { currency: 'INR', taxCategories: [{ id: 't18', rate: 18 }], trackInventory: false, accounts: [], fiscalYearStartMonth: 4 } } as unknown as Business;
const found = (source: string) =>
  findings(source, 'Business 047', [
    dataset({ id: 'customers', title: 'Customers', entity: 'contacts', sheet: templateSheet('Contacts', ['Type', 'Name'], [['Customer', 'Sharma Traders'], ['Customer', 'Asha Stores']]), count: 2 }),
    dataset({ id: 'invoices', title: 'Sales invoices', entity: 'sales', sheet: templateSheet('Sales Invoices', ['Invoice No', 'Date', 'Customer', 'Item', 'Qty', 'Rate', 'GST %'], [['INV-1', '2026-03-04', 'Sharma Traders', 'Rod', '1', '250', '18']]), count: 1 }),
  ], [{ label: 'Cancelled invoices', count: 3, reason: 'They were cancelled, so they are not brought over.' }]);

describe('what we found, for Elixir Books (as before)', () => {
  it('reads the same while loading and once loaded, and hands on plans with the source counts', async () => {
    const onReady = vi.fn<(plans: SheetPlan[]) => void>();
    let release!: () => void;
    const load = vi.fn(() => new Promise<ReturnType<typeof found>>((resolve) => (release = () => resolve(found('elixir-books')))));
    render(<FindingsScreen title="Elixir Books" who="Business 047" loadKey="conn_1" load={load} business={business} onBack={() => {}} onReady={onReady} />);

    expect(screen.getByRole('heading', { name: 'Reading your Elixir Books data' })).toBeTruthy();
    expect(screen.getByText('This takes a few seconds. We only read; nothing in your old account is changed.')).toBeTruthy();
    expect(screen.getByText('Elixir Books · Business 047')).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);

    release();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Here’s what we found' })).toBeTruthy());
    expect(screen.getByText(/This is what Business 047 in Elixir Books has that Test Co can use/)).toBeTruthy();
    expect(screen.getByText(/Cancelled invoices: 3\./)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Review 3 records/ }));
    expect(onReady).toHaveBeenCalledTimes(1);
    const plans = onReady.mock.calls[0][0];
    expect(plans.map((p) => [p.id, p.entity, p.sourceCount])).toEqual([['Elixir Books:customers', 'contacts', 2], ['Elixir Books:invoices', 'sales', 1]]);
  });

  it('is read again only when what is read changes', async () => {
    const load = vi.fn(async () => found('elixir-books'));
    const view = render(<FindingsScreen title="Elixir Books" who="Business 047" loadKey="conn_1" load={load} business={business} onBack={() => {}} onReady={() => {}} />);
    await waitFor(() => screen.getByRole('heading', { name: 'Here’s what we found' }));
    view.rerender(<FindingsScreen title="Elixir Books" who="Business 047" loadKey="conn_1" load={async () => found('elixir-books')} business={business} onBack={() => {}} onReady={() => {}} />);
    expect(load).toHaveBeenCalledTimes(1);
    const again = vi.fn(async () => found('elixir-books'));
    view.rerender(<FindingsScreen title="Elixir Books" who="Business 052" loadKey="conn_2" load={again} business={business} onBack={() => {}} onReady={() => {}} />);
    await waitFor(() => expect(again).toHaveBeenCalledTimes(1));
  });

  it('says so when the server could not be read, and Try again asks again', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('Elixir Books could not be reached just now.')).mockResolvedValueOnce(found('elixir-books'));
    render(<FindingsScreen title="Elixir Books" who="Business 047" loadKey="conn_1" load={load} business={business} onBack={() => {}} onReady={() => {}} />);
    await waitFor(() => screen.getByText('Elixir Books could not be reached just now.'));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => screen.getByRole('heading', { name: 'Here’s what we found' }));
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe('what we found, for a file provider', () => {
  it('names the provider and its files, and an empty export says to check the files', async () => {
    render(
      <FindingsScreen
        title="Acme Books"
        who="Contacts.csv, Invoices.csv"
        loadKey="files"
        load={async () => findings('zoho-books', 'Test Co', [dataset({ id: 'contacts', title: 'Contacts', entity: 'contacts', sheet: templateSheet('Contacts', ['Type', 'Name'], []), count: 0 })])}
        emptyHint="If you expected some, go back and check you chose the right files."
        business={business}
        onBack={() => {}}
        onReady={() => {}}
      />,
    );
    await waitFor(() => screen.getByRole('heading', { name: 'Here’s what we found' }));
    expect(screen.getByText('Acme Books · Contacts.csv, Invoices.csv')).toBeTruthy();
    expect(screen.getByText(/We didn’t find any customers, items or invoices in Contacts.csv, Invoices.csv\. If you expected some, go back and check you chose the right files\./)).toBeTruthy();
  });
});

describe('the upload step for a file provider', () => {
  it('asks for the provider’s files and hands them over, name and bytes', async () => {
    const provider: FileProvider = { id: 'zoho-books', title: 'Acme Books', fileHint: 'The Contacts and Invoices exports from Acme Books, as .csv.', accept: '.csv', multiple: true, convert: async () => found('zoho-books') };
    const onFiles = vi.fn();
    const { container } = render(<ProviderFileScreen provider={provider} business={business} onBack={() => {}} onFiles={onFiles} />);
    expect(screen.getByRole('heading', { name: 'Bring your Acme Books data' })).toBeTruthy();
    expect(screen.getByText(/The Contacts and Invoices exports from Acme Books, as \.csv\. Nothing is saved until you have reviewed it in Test Co\./)).toBeTruthy();
    const input = container.querySelector('input[type=file]') as HTMLInputElement;
    expect(input.accept).toBe('.csv');
    expect(input.multiple).toBe(true);
    const file = new File(['Name\nAsha\n'], 'Contacts.csv', { type: 'text/csv' });
    if (!('arrayBuffer' in file)) Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode('Name\nAsha\n').buffer });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(onFiles).toHaveBeenCalledTimes(1));
    const [[files]] = onFiles.mock.calls;
    expect(files[0].name).toBe('Contacts.csv');
    expect(new TextDecoder().decode(files[0].data)).toBe('Name\nAsha\n');
  });
});
