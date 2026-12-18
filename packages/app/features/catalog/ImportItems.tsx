import React, { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, ScrollView, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { Badge } from '@esmart/ui/components/Badge';
import { Button } from '@esmart/ui/components/Button';
import { Card } from '@esmart/ui/components/Card';
import { TextField } from '@esmart/ui/components/Field';
import { ListRow } from '@esmart/ui/components/ListRow';
import { Text } from '@esmart/ui/components/Text';
import { useToast } from '@esmart/ui/components/Toast';
import { FormContainer } from '@esmart/ui/components/Layout';
import { SHOW_SCROLLBAR } from '@esmart/ui/theme/breakpoints';
import { parseCsv } from '@esmart/core/lib/csv';
import { customFieldColumns, guessItemColumns, itemsFromCsv, type ImportedItem, type ItemImportField, type ItemImportRow } from '@esmart/core/domain/itemImport';
import type { CustomField } from '@esmart/core/domain/customFields';
import { ImportFlow, type ColumnMapping, type ImportColumn } from '../import/ImportFlow';
import { SampleSheet, type ImportSample } from '../import/SampleSheet';
import { readXlsx } from '../import/readXlsx';
import { formatMoney, formatPercent } from '@esmart/core/lib/format';
import { today } from '@esmart/core/lib/date';
import { api } from '../../remote/api';
import { describeError } from '../../remote/errors';
import { refreshSoon } from '../../remote/refresh';
import { itemsChanged } from '../../remote/queries';
import { pickCsvOnWeb } from '../../components/pickCsv';
import { useBaseCurrency, useHasModule, useTaxCategories } from '../../store/selectors';
import { useAppStore } from '../../store/appStore';
import { useCustomFields } from '../customFields/CustomFieldsSection';

type Outcome = { index: number; status: 'created' | 'duplicate' | 'invalid'; issues?: { message?: string }[] };
/** Every column the sheet reads, in order: its field and its header as spreadsheets have it (in English in every language). */
const ITEM_COLUMNS: [field: ItemImportField, header: string][] = [
  ['name', 'Name'],
  ['sku', 'SKU'],
  ['type', 'Type'],
  ['unit', 'Unit'],
  ['salePrice', 'Sale Price'],
  ['purchasePrice', 'Purchase Price'],
  ['taxRate', 'GST %'],
  ['hsnCode', 'HSN'],
  ['barcode', 'Barcode'],
  ['openingStock', 'Opening Stock'],
  ['reorderLevel', 'Reorder Level'],
  ['description', 'Description'],
];
/**
 * The sample's records: goods in the units most sheets use (Nos, Kgs, Ltrs) at different GST rates,
 * and a service under its SAC, with no stock (a service always bills in Nos). Each imports as it stands.
 */
const SAMPLE_ITEMS: Partial<Record<ItemImportField, string>>[] = [
  { name: 'Ball Bearing 6203', sku: 'BRG-6203', type: 'Goods', unit: 'Nos', salePrice: '250', purchasePrice: '180', taxRate: '18', hsnCode: '84821011', barcode: '8901234567890', openingStock: '40', reorderLevel: '10', description: 'Deep groove ball bearing' },
  { name: 'Basmati Rice', sku: 'RICE-BAS', type: 'Goods', unit: 'Kgs', salePrice: '95', purchasePrice: '78', taxRate: '5', hsnCode: '10063020', barcode: '8901234567906', openingStock: '250', reorderLevel: '50', description: 'Long grain, loose' },
  { name: 'Engine Oil 20W-40', sku: 'OIL-2040', type: 'Goods', unit: 'Ltrs', salePrice: '420', purchasePrice: '340', taxRate: '18', hsnCode: '27101980', barcode: '', openingStock: '24', reorderLevel: '6', description: '' },
  { name: 'Machine Servicing', sku: 'SRV-001', type: 'Service', unit: 'Nos', salePrice: '800', purchasePrice: '', taxRate: '18', hsnCode: '998719', barcode: '', openingStock: '', reorderLevel: '', description: 'Labour, per visit' },
];
/**
 * Stock columns, read only where the plan keeps stock (the inventory module: Smart Pro and Business).
 * On Free and Smart Basic items keep no stock, as the item form shows no stock fields, so the import
 * neither asks for them nor offers them in its sample.
 */
const STOCK_FIELDS: readonly ItemImportField[] = ['openingStock', 'reorderLevel'];
const columnsFor = (tracksStock: boolean) => ITEM_COLUMNS.filter(([field]) => tracksStock || !STOCK_FIELDS.includes(field));
const itemFields = (tracksStock: boolean): ItemImportField[] => columnsFor(tracksStock).map(([field]) => field);

/**
 * A sample of the sheet: every column it reads and the sample records; the business's own item fields
 * after them. `download` offers it as an Excel sheet to fill in (the web flow, which takes .xlsx back).
 */
const itemSample = (custom: CustomField[], tracksStock: boolean, download = false): ImportSample => ({
  columns: [...columnsFor(tracksStock).map(([, header]) => header), ...custom.map((f) => f.label)],
  rows: SAMPLE_ITEMS.map((item) => [...columnsFor(tracksStock).map(([field]) => item[field] ?? ''), ...custom.map(() => '')]),
  ...(download && { file: 'items-sample' }),
});
/** An Excel sheet's first worksheet, read on the device: the template downloaded from the sample comes back as one. */
const readSheet = async (_fileName: string, base64: string) => readXlsx(base64);
const sampleCsv = (custom: CustomField[], tracksStock: boolean) => {
  const s = itemSample(custom, tracksStock);
  return [s.columns, ...s.rows].map((r) => r.join(',')).join('\n');
};
/** The hint, with the columns the business's own fields are read from. */
const withCustomHint = (hint: string, custom: CustomField[], line: (labels: string) => string) => (custom.length ? `${hint} ${line(custom.map((f) => f.label).join(', '))}` : hint);
type ItemRecord = ImportedItem & { row: number };

/**
 * On the web: the shared ImportFlow (choose the file, match its columns, check, import). Phones keep
 * the paste screen below until ImportFlow can pick a file there.
 */
export function ImportItems() {
  return Platform.OS === 'web' ? <ImportItemsFlow /> : <ImportItemsPaste />;
}

function ImportItemsFlow() {
  const { t: tr } = useTranslation(['inventory', 'common']);
  const router = useRouter();
  const toast = useToast();
  const companyId = useAppStore((s) => s.activeCompanyId);
  const currency = useBaseCurrency();
  const taxCategories = useTaxCategories();
  const tracksStock = useHasModule('inventory');
  const customFields = useCustomFields('item');
  // Which of the business's own fields the file has a column for (by header), kept for the request.
  const customColumns = useRef<Record<string, number>>({});

  const fields = useMemo(() => itemFields(tracksStock).map((key) => ({ key, label: tr(`inventory:import.field.${key}`), required: key === 'name' })), [tr, tracksStock]);
  const detect = useCallback((rows: string[][]) => ({ headerRow: 0, mapping: guessItemColumns(rows[0] ?? []) }), []);
  const toRecords = useCallback(
    (rows: string[][], headerRow: number, mapping: ColumnMapping) => {
      customColumns.current = headerRow >= 0 ? customFieldColumns(rows[headerRow] ?? [], customFields) : {};
      // itemsFromCsv reads the row after its first as data: hand it the header and what follows.
      const read = itemsFromCsv(rows.slice(Math.max(headerRow, 0)), mapping as Partial<Record<ItemImportField, number>>, {
        currency,
        taxCategories,
        trackInventory: tracksStock,
        openingStockDate: today(),
        customFields: { fields: customFields, columns: customColumns.current },
      });
      const offset = Math.max(headerRow, 0);
      return {
        records: read.filter((r) => r.item).map((r) => ({ ...r.item!, row: r.line + offset })),
        errors: read.filter((r) => !r.item).map((r) => ({ row: r.line + offset, message: r.problems.join(' · ') })),
      };
    },
    [currency, taxCategories, tracksStock, customFields],
  );
  const taxRate = useCallback((id: string) => taxCategories.find((c) => c.id === id)?.rate ?? 0, [taxCategories]);
  const columns = useMemo<ImportColumn<ItemRecord>[]>(
    () => [
      { key: 'sku', label: tr('common:table.sku'), render: (i) => i.sku },
      { key: 'name', label: tr('common:table.name'), render: (i) => i.name },
      { key: 'unit', label: tr('common:table.unit'), render: (i) => i.unit },
      { key: 'tax', label: tr('inventory:import.col.tax'), render: (i) => formatPercent(taxRate(i.taxCategoryId)) },
      ...(tracksStock ? [{ key: 'stock', label: tr('inventory:import.col.stock'), align: 'right' as const, render: (i: ItemRecord) => (i.openingStock ? `${i.openingStock} ${i.unit}` : '') }] : []),
      { key: 'price', label: tr('inventory:import.col.price'), align: 'right', render: (i) => formatMoney(i.salePrice) },
    ],
    [tr, taxRate, tracksStock],
  );
  const hint = tr('inventory:import.fileHint');

  const send = async (records: ItemRecord[], dryRun: boolean) => {
    const { data, error } = await api.POST('/companies/{companyId}/items/import', {
      params: { path: { companyId } },
      body: { rows: records.map(({ row: _row, ...item }) => item) as never, dryRun, customFieldColumns: Object.keys(customColumns.current) },
    });
    if (error || !data) throw error ?? new Error('No answer from the server');
    return data;
  };

  return (
    <ImportFlow<ItemRecord>
      hint={withCustomHint(hint, customFields, (labels) => tr('inventory:import.customColumns', { labels }))}
      accept={['.xlsx', '.csv']}
      parseRemote={readSheet}
      fields={fields}
      detect={detect}
      toRecords={toRecords}
      columns={columns}
      maxRecords={1000}
      sample={itemSample(customFields, tracksStock, true)}
      onDryRun={async (records) => {
        const res = await send(records, true);
        return {
          // A required field the file has no column for: said here, the items are still created.
          summary: [tr('inventory:import.dryRun', { created: res.created ?? 0, skipped: res.skipped ?? 0, invalid: res.invalid ?? 0 }), ...(res.warnings ?? [])].join(' · '),
          rowFlags: (res.results ?? []).map((r) =>
            r.status === 'duplicate' ? [tr('inventory:import.status.duplicate'), ...(r.issues ?? []).map((x) => x.message)].join(' · ') : r.status === 'invalid' ? (r.issues ?? []).map((x) => x.message).join(' · ') : undefined,
          ),
        };
      }}
      onConfirm={async (records) => {
        const res = await send(records, false);
        refreshSoon();
        itemsChanged();
        toast.show(tr('inventory:import.done', { count: res.created ?? 0 }), 'success', {
          icon: 'tag-check-outline',
          detail: tr('inventory:import.skipped', { count: (res.skipped ?? 0) + (res.invalid ?? 0) }),
        });
        router.replace('/(app)/catalog/items');
      }}
      confirmLabel={(count) => tr('inventory:import.import', { count })}
    />
  );
}

/**
 * Items from a spreadsheet, as contacts are: read on the device (core/domain/itemImport), checked
 * by the server without saving (a dry run), then created in one go, opening stock and all. Rows the
 * sheet gets wrong, and items already in the book (same SKU, barcode or name), are shown and left out.
 */
function ImportItemsPaste() {
  const t = useTheme();
  const router = useRouter();
  const toast = useToast();
  const { t: tr } = useTranslation(['inventory', 'common']);
  const companyId = useAppStore((s) => s.activeCompanyId);
  const currency = useBaseCurrency();
  const taxCategories = useTaxCategories();
  const tracksStock = useHasModule('inventory');
  const [text, setText] = useState('');
  const [outcomes, setOutcomes] = useState<Outcome[] | null>(null);
  const [busy, setBusy] = useState(false);
  const customFields = useCustomFields('item');
  const [warnings, setWarnings] = useState<string[]>([]);

  // Read on every change: the preview shows what the sheet holds before anything is sent.
  const parsed = useMemo(() => {
    const rows = parseCsv(text);
    if (rows.length < 2) return { rows: [] as ItemImportRow[], columns: {} as ReturnType<typeof guessItemColumns>, custom: {} as Record<string, number> };
    const columns = guessItemColumns(rows[0]);
    const custom = customFieldColumns(rows[0], customFields);
    return { rows: itemsFromCsv(rows, columns, { currency, taxCategories, trackInventory: tracksStock, openingStockDate: today(), customFields: { fields: customFields, columns: custom } }), columns, custom };
  }, [text, currency, taxCategories, tracksStock, customFields]);
  const good = parsed.rows.filter((r) => r.item);
  const noName = parsed.rows.length > 0 && parsed.columns.name === undefined;
  const changeText = (v: string) => {
    setText(v);
    setOutcomes(null);
    setWarnings([]);
  };

  const send = async (dryRun: boolean) => {
    setBusy(true);
    try {
      const { data, error } = await api.POST('/companies/{companyId}/items/import', {
        params: { path: { companyId } },
        body: { rows: good.map((r) => r.item!) as never, dryRun, customFieldColumns: Object.keys(parsed.custom) },
      });
      if (error || !data) throw error ?? new Error('No answer from the server');
      setOutcomes((data.results ?? []) as Outcome[]);
      setWarnings(data.warnings ?? []);
      if (!dryRun) {
        refreshSoon();
        itemsChanged();
        toast.show(tr('inventory:import.done', { count: data.created ?? 0 }), 'success', {
          icon: 'tag-check-outline',
          detail: tr('inventory:import.skipped', { count: (data.skipped ?? 0) + (data.invalid ?? 0) }),
        });
        router.replace('/(app)/catalog/items');
      }
    } catch (err) {
      toast.show(describeError(err, tr), 'error');
    } finally {
      setBusy(false);
    }
  };

  const outcomeOf = (goodIndex: number) => outcomes?.find((o) => o.index === goodIndex);
  const willCreate = outcomes ? outcomes.filter((o) => o.status === 'created').length : good.length;
  const taxRate = (id: string) => taxCategories.find((c) => c.id === id)?.rate ?? 0;

  return (
    <FormContainer>
      <ScrollView contentContainerStyle={{ padding: t.spacing.lg, gap: t.spacing.lg, paddingBottom: t.spacing.xxxl }} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={SHOW_SCROLLBAR}>
        <Text variant="small" tone="muted">
          {withCustomHint(tr(tracksStock ? 'inventory:import.hint' : 'inventory:import.hintNoStock'), customFields, (labels) => tr('inventory:import.customColumns', { labels }))}
        </Text>
        {Platform.OS === 'web' ? (
          <Button
            title={tr('inventory:import.chooseFile')}
            icon="upload"
            variant="secondary"
            onPress={() =>
              void pickCsvOnWeb().then((csv) => {
                if (csv !== null) changeText(csv);
              })
            }
          />
        ) : null}
        <SampleSheet sample={itemSample(customFields, tracksStock)} />
        <TextField label={tr('inventory:import.paste')} value={text} onChangeText={changeText} placeholder={sampleCsv(customFields, tracksStock)} multiline autoCapitalize="none" />

        {noName ? (
          <Text variant="caption" tone="bad">
            {tr('inventory:import.noNameColumn')}
          </Text>
        ) : null}

        {warnings.map((w) => (
          <Text key={w} variant="caption" tone="warn">
            {w}
          </Text>
        ))}

        {parsed.rows.length ? (
          <>
            <Text variant="body" weight="600">
              {tr('inventory:import.summary', { total: parsed.rows.length, good: good.length })}
            </Text>
            <Card padded={false}>
              {parsed.rows.slice(0, 200).map((r, i) => {
                const outcome = r.item ? outcomeOf(good.indexOf(r)) : undefined;
                const problems = r.problems.length ? r.problems : (outcome?.issues ?? []).map((x) => x.message ?? '');
                const status = !r.item ? 'invalid' : outcome?.status;
                const it = r.item;
                return (
                  <ListRow
                    key={r.line}
                    title={it?.name ?? tr('inventory:import.line', { line: r.line })}
                    subtitle={
                      problems.length
                        ? problems.join(' · ')
                        : [it?.sku, it?.unit, it ? formatMoney(it.salePrice) : '', it ? formatPercent(taxRate(it.taxCategoryId)) : '', it?.openingStock ? `${it.openingStock} ${it.unit}` : '']
                            .filter(Boolean)
                            .join(' · ')
                    }
                    right={
                      status === 'invalid' ? (
                        <Badge label={tr('inventory:import.status.invalid')} tone="danger" size="sm" />
                      ) : status === 'duplicate' ? (
                        <Badge label={tr('inventory:import.status.duplicate')} tone="warning" size="sm" />
                      ) : status === 'created' ? (
                        <Badge label={tr('inventory:import.status.ready')} tone="success" size="sm" />
                      ) : null
                    }
                    divider={i < Math.min(parsed.rows.length, 200) - 1}
                  />
                );
              })}
            </Card>
            {parsed.rows.length > 200 ? (
              <Text variant="caption" tone="muted">
                {tr('inventory:import.more', { count: parsed.rows.length - 200 })}
              </Text>
            ) : null}
          </>
        ) : null}

        <View style={{ flexDirection: 'row', gap: t.spacing.md }}>
          <Button title={tr('inventory:import.check')} variant="secondary" onPress={() => void send(true)} loading={busy && !outcomes} disabled={busy || !good.length || good.length > 1000} style={{ flex: 1 }} />
          <Button
            title={tr('inventory:import.import', { count: willCreate })}
            onPress={() => void send(false)}
            loading={busy && !!outcomes}
            // Checked first, so the count on the button is what the server will create.
            disabled={busy || !outcomes || !willCreate}
            style={{ flex: 1 }}
          />
        </View>
        {good.length > 1000 ? (
          <Text variant="caption" tone="bad">
            {tr('inventory:import.tooMany')}
          </Text>
        ) : null}
      </ScrollView>
    </FormContainer>
  );
}
