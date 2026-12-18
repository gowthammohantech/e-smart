import React, { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, ScrollView, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { Badge } from '@esmart/ui/components/Badge';
import { Button } from '@esmart/ui/components/Button';
import { Card } from '@esmart/ui/components/Card';
import { Segmented, TextField } from '@esmart/ui/components/Field';
import { ListRow } from '@esmart/ui/components/ListRow';
import { Text } from '@esmart/ui/components/Text';
import { useToast } from '@esmart/ui/components/Toast';
import { FormContainer } from '@esmart/ui/components/Layout';
import { SHOW_SCROLLBAR } from '@esmart/ui/theme/breakpoints';
import { guessColumns, parseCsv, partiesFromCsv, type ImportedParty, type ImportField, type ImportKind, type ImportRow } from '@esmart/core/domain/partyImport';
// import { formatMoney } from '@esmart/core/lib/format'; // for the opening balance column, left out for now
import { api } from '../../remote/api';
import { describeError } from '../../remote/errors';
import { refreshSoon } from '../../remote/refresh';
import { partiesChanged } from '../../remote/queries';
import { useBaseCurrency, useHasModule, usePlan } from '../../store/selectors';
import { buysFrom } from '@esmart/core/domain/partyKinds';
import { useAppStore } from '../../store/appStore';
import { useCustomFields } from '../customFields/CustomFieldsSection';
import { CAN_PICK_FILES, pickFile } from '../import/pickFile';
import { ImportFlow, type ColumnMapping, type ImportColumn } from '../import/ImportFlow';
import { SampleSheet, type ImportSample } from '../import/SampleSheet';
import { readXlsx } from '../import/readXlsx';

type Outcome = { index: number; status: 'created' | 'duplicate' | 'invalid'; issues?: { message?: string }[] };
const KINDS: ImportKind[] = ['customer', 'supplier', 'both', 'general'];

/**
 * The types this plan can import, as the contact form offers them: suppliers, and parties that are
 * both, are the buying side's, which Free and Basic leave out (the server refuses them there too).
 * Free imports customers only. `check` turns a row whose own type column says one the plan leaves out
 * into a problem, shown before import.
 */
function useImportKinds() {
  const { t: tr } = useTranslation(['contacts']);
  const hasPurchases = useHasModule('purchases');
  const customersOnly = usePlan() === 'free';
  const kinds = useMemo(
    () => (customersOnly ? (['customer'] as ImportKind[]) : KINDS.filter((k) => hasPurchases || !buysFrom(k))),
    [hasPurchases, customersOnly],
  );
  const check = useCallback(
    (rows: ImportRow[]): ImportRow[] =>
      rows.map((r) => {
        if (!r.party) return r;
        if (customersOnly && r.party.kind !== 'customer') return { ...r, party: undefined, problems: [tr('contacts:import.customersOnly')] };
        if (!hasPurchases && buysFrom(r.party.kind)) return { ...r, party: undefined, problems: [tr('contacts:import.needsPurchases')] };
        return r;
      }),
    [hasPurchases, customersOnly, tr],
  );
  return { kinds, check, sample: useMemo(() => sampleFor(kinds), [kinds]) };
}

/**
 * The import named for who comes in, as the section is (navigation/sectionLabel): Customers on a plan
 * that only sells (Free, Basic), Customers / Suppliers once it buys too.
 */
export function useImportLabels() {
  const { t: tr } = useTranslation(['contacts']);
  const customersOnly = !useHasModule('purchases');
  return useMemo(
    () => ({
      title: customersOnly ? tr('contacts:import.titleCustomers') : tr('contacts:import.title'),
      done: (count: number) => (customersOnly ? tr('contacts:import.doneCustomers', { count }) : tr('contacts:import.done', { count })),
    }),
    [customersOnly, tr],
  );
}
/**
 * A sample of the sheet: every column it reads, named as spreadsheets have them (in English in every
 * language), and records of each type the plan imports: customers on every plan, then a supplier, a
 * party that is both and another contact where the plan takes them. Every row imports as it stands
 * (real GSTIN checksums), so the downloaded sheet can be tried before it is filled in.
 */
// Opening Balance and Dr/Cr left out for now, as on the contact form; to bring back later.
// columns: [..., 'Country', 'Opening Balance', 'Dr/Cr', 'Credit Limit', ...], row: [..., 'India', '12500', 'Dr', '50000', ...]
const SAMPLE_COLUMNS = ['Name', 'Display Name', 'Code', 'Type', 'GSTIN', 'PAN', 'Email', 'Phone', 'Address', 'Address 2', 'City', 'State', 'PIN Code', 'Country', 'Credit Limit', 'Credit Days', 'Notes'];
const SAMPLE_ROWS: Record<ImportKind, string[][]> = {
  customer: [
    ['Murugan Traders', 'Murugan', 'CUS-001', 'Customer', '33AAACM1234A1ZF', 'AAACM1234A', 'accounts@murugan.in', '9840012345', '12 Anna Salai', 'Teynampet', 'Chennai', 'Tamil Nadu', '600018', 'India', '50000', '30', 'Pays by cheque'],
    ['Kaveri Agencies', 'Kaveri', 'CUS-002', 'Customer', '29AAKCK4321P1ZZ', 'AAKCK4321P', 'billing@kaveriagencies.in', '9845067890', '88 MG Road', '', 'Bengaluru', 'Karnataka', '560001', 'India', '100000', '45', ''],
    ['Lakshmi Stores', '', 'CUS-003', 'Customer', '', '', '', '9443012345', '5 Gandhi Road', '', 'Madurai', 'Tamil Nadu', '625001', 'India', '', '0', 'Not registered for GST'],
  ],
  supplier: [['Sri Balaji Textiles', 'Balaji', 'SUP-001', 'Supplier', '33AAGFS5678K1ZO', 'AAGFS5678K', 'sales@balajitextiles.in', '9894054321', '45 Mill Road', '', 'Tiruppur', 'Tamil Nadu', '641604', 'India', '', '60', '']],
  both: [['Ravi Kumar Enterprises', 'RK Enterprises', 'RKE-001', 'Both', '33AABPR9876L1ZZ', 'AABPR9876L', 'ravi@rkenterprises.in', '9787011223', '7 Omalur Main Road', '', 'Salem', 'Tamil Nadu', '636001', 'India', '25000', '30', 'Buys and sells']],
  general: [['Senthil Properties', '', '', 'Other', '', '', '', '9884055667', '21 TTK Road', 'Alwarpet', 'Chennai', 'Tamil Nadu', '600018', 'India', '', '', 'Office landlord']],
};
const sampleFor = (kinds: ImportKind[]): ImportSample => ({
  columns: SAMPLE_COLUMNS,
  rows: kinds.flatMap((k) => SAMPLE_ROWS[k]),
  file: kinds.some(buysFrom) ? 'customers-suppliers-sample' : 'customers-sample',
});
const sampleCsv = (sample: ImportSample) => [sample.columns, ...sample.rows].map((r) => r.join(',')).join('\n');
/** An Excel sheet's first worksheet, read on the device: the template downloaded from the sample comes back as one. */
const readSheet = async (_fileName: string, base64: string) => readXlsx(base64);

// 'openingBalance', 'openingSide' left out for now (after 'country'); to bring back later.
const PARTY_FIELDS: ImportField[] = ['name', 'displayName', 'code', 'kind', 'taxId', 'pan', 'email', 'phone', 'line1', 'line2', 'city', 'state', 'postalCode', 'country', 'creditLimit', 'paymentTermsDays', 'notes'];
/** A sheet's opening balance and Dr/Cr columns are not read: every imported party starts at zero. */
function withoutOpening<T extends Partial<Record<ImportField, number>>>(mapping: T): T {
  const { openingBalance: _balance, openingSide: _side, ...rest } = mapping;
  return rest as T;
}
type PartyRecord = ImportedParty & { row: number };

/**
 * On the web: the shared ImportFlow (choose the file, match its columns, check, import), as items
 * have. Phones keep the paste screen until ImportFlow can pick a file there.
 */
export function ImportContacts() {
  return Platform.OS === 'web' ? <ImportContactsFlow /> : <ImportContactsPaste />;
}

function ImportContactsFlow() {
  const t = useTheme();
  const router = useRouter();
  const toast = useToast();
  const { t: tr } = useTranslation(['contacts', 'common']);
  const companyId = useAppStore((s) => s.activeCompanyId);
  const currency = useBaseCurrency();
  const contactFields = useCustomFields('party');
  const [kind, setKind] = useState<ImportKind>('customer');
  const { kinds, check, sample } = useImportKinds();
  const labels = useImportLabels();

  const fields = useMemo(() => PARTY_FIELDS.map((key) => ({ key, label: tr(`contacts:import.field.${key}`), required: key === 'name' })), [tr]);
  const detect = useCallback((rows: string[][]) => ({ headerRow: 0, mapping: guessColumns(rows[0] ?? []) }), []);
  const toRecords = useCallback(
    (rows: string[][], headerRow: number, mapping: ColumnMapping) => {
      const offset = Math.max(headerRow, 0);
      // partiesFromCsv reads the row after its first as data, and its first for custom-field headers.
      const read = check(partiesFromCsv(rows.slice(offset), withoutOpening(mapping as Partial<Record<ImportField, number>>), { kind, currency }, contactFields));
      return {
        records: read.filter((r) => r.party).map((r) => ({ ...r.party!, row: r.line + offset })),
        errors: read.filter((r) => !r.party).map((r) => ({ row: r.line + offset, message: r.problems.join(' · ') })),
      };
    },
    [kind, currency, contactFields, check],
  );
  const columns = useMemo<ImportColumn<PartyRecord>[]>(
    () => [
      { key: 'kind', label: tr('contacts:import.field.kind'), render: (p) => tr(`contacts:kind.${p.kind}`) },
      { key: 'name', label: tr('contacts:import.field.name'), render: (p) => p.name },
      { key: 'details', label: tr('contacts:import.col.details'), render: (p) => [p.taxId, p.phone, p.billingAddress.state].filter(Boolean).join(' · ') },
      // { key: 'balance', label: tr('contacts:import.col.balance'), align: 'right', render: (p) => (p.openingBalance.minor ? formatMoney(p.openingBalance) : '') },
    ],
    [tr],
  );

  const send = async (records: PartyRecord[], dryRun: boolean) => {
    const { data, error } = await api.POST('/companies/{companyId}/parties/import', {
      params: { path: { companyId } },
      body: { rows: records.map(({ row: _row, ...party }) => party) as never, dryRun },
    });
    if (error || !data) throw error ?? new Error('No answer from the server');
    return data;
  };

  return (
    <ImportFlow<PartyRecord>
      hint={tr('contacts:import.fileHint')}
      accept={['.xlsx', '.csv']}
      parseRemote={readSheet}
      fields={fields}
      detect={detect}
      toRecords={toRecords}
      columns={columns}
      maxRecords={1000}
      sample={sample}
      // One type to choose from (Free: customers only) is no choice: not asked, every row is that type.
      options={
        kinds.length > 1 ? (
          <View style={{ gap: t.spacing.xs }}>
            <Text variant="caption" tone="muted" weight="600">
              {tr('contacts:import.defaultKind')}
            </Text>
            <Segmented options={kinds.map((k) => ({ value: k, label: tr(`contacts:kind.${k}`) }))} value={kind} onChange={(v) => setKind(v as ImportKind)} />
          </View>
        ) : undefined
      }
      onDryRun={async (records) => {
        const res = await send(records, true);
        const results = (res.results ?? []) as Outcome[];
        const created = results.filter((r) => r.status === 'created').length;
        return {
          summary: tr('contacts:import.summary', { total: records.length, good: created }),
          rowFlags: results.map((r) =>
            r.status === 'duplicate' ? tr('contacts:import.status.duplicate') : r.status === 'invalid' ? (r.issues ?? []).map((x) => x.message).join(' · ') : undefined,
          ),
        };
      }}
      onConfirm={async (records) => {
        const res = await send(records, false);
        refreshSoon();
        partiesChanged();
        toast.show(labels.done(res.created ?? 0), 'success', { icon: 'account-check-outline', detail: tr('contacts:import.skipped', { count: records.length - (res.created ?? 0) }) });
        router.replace('/(app)/(tabs)/parties');
      }}
      confirmLabel={(count) => tr('contacts:import.import', { count })}
    />
  );
}

/**
 * Contacts from a spreadsheet: read on the device (core/domain/partyImport), checked by the server
 * without saving (a dry run), then created in one go. Rows the sheet gets wrong, and contacts already
 * in the book, are shown and left out.
 */
function ImportContactsPaste() {
  const t = useTheme();
  const router = useRouter();
  const toast = useToast();
  const { t: tr } = useTranslation(['contacts', 'common']);
  const companyId = useAppStore((s) => s.activeCompanyId);
  const currency = useBaseCurrency();
  const [text, setText] = useState('');
  const [kind, setKind] = useState<ImportKind>('customer');
  const [outcomes, setOutcomes] = useState<Outcome[] | null>(null);
  const [busy, setBusy] = useState(false);
  // The company's contact fields: columns named after them fill them in.
  const contactFields = useCustomFields('party');
  const { kinds, check, sample } = useImportKinds();
  const labels = useImportLabels();
  // The paste screen takes CSV only, so its sample has no Excel download.
  const shown = useMemo(() => ({ ...sample, file: undefined }), [sample]);

  // Read on every change: the preview shows what the sheet holds before anything is sent.
  const parsed = useMemo(() => {
    const rows = parseCsv(text);
    if (rows.length < 2) return { rows: [] as ImportRow[], columns: {} };
    const columns = withoutOpening(guessColumns(rows[0]));
    return { rows: check(partiesFromCsv(rows, columns, { kind, currency }, contactFields)), columns };
  }, [text, kind, currency, contactFields, check]);
  const good = parsed.rows.filter((r) => r.party);
  const noName = parsed.rows.length > 0 && parsed.columns.name === undefined;

  const send = async (dryRun: boolean) => {
    setBusy(true);
    try {
      const { data, error } = await api.POST('/companies/{companyId}/parties/import', {
        params: { path: { companyId } },
        body: { rows: good.map((r) => r.party!) as never, dryRun },
      });
      if (error || !data) throw error ?? new Error('No answer from the server');
      setOutcomes((data.results ?? []) as Outcome[]);
      if (!dryRun) {
        refreshSoon();
        partiesChanged();
        toast.show(labels.done(data.created ?? 0), 'success', { icon: 'account-check-outline', detail: tr('contacts:import.skipped', { count: parsed.rows.length - (data.created ?? 0) }) });
        router.replace('/(app)/(tabs)/parties');
      }
    } catch (err) {
      toast.show(describeError(err, tr), 'error');
    } finally {
      setBusy(false);
    }
  };

  const outcomeOf = (goodIndex: number) => outcomes?.find((o) => o.index === goodIndex);
  const willCreate = outcomes ? outcomes.filter((o) => o.status === 'created').length : good.length;

  return (
    <FormContainer wide>
      <ScrollView contentContainerStyle={{ padding: t.spacing.lg, gap: t.spacing.lg, paddingBottom: t.spacing.xxxl }} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={SHOW_SCROLLBAR}>
        <Text variant="small" tone="muted">
          {tr('contacts:import.hint')}
        </Text>
        {kinds.length > 1 ? (
          <View style={{ gap: t.spacing.xs }}>
            <Text variant="caption" tone="muted" weight="600">
              {tr('contacts:import.defaultKind')}
            </Text>
            <Segmented options={kinds.map((k) => ({ value: k, label: tr(`contacts:kind.${k}`) }))} value={kind} onChange={(v) => { setKind(v as ImportKind); setOutcomes(null); }} />
          </View>
        ) : null}
        <SampleSheet sample={shown} />
        {CAN_PICK_FILES ? (
          <Button
            title={tr('contacts:import.chooseFile')}
            icon="upload"
            variant="secondary"
            onPress={() =>
              void pickFile(['.csv']).then(async (file) => {
                if (!file) return;
                setText(await file.text());
                setOutcomes(null);
              })
            }
          />
        ) : null}
        <TextField
          label={tr('contacts:import.paste')}
          value={text}
          onChangeText={(v) => { setText(v); setOutcomes(null); }}
          placeholder={sampleCsv(sample)}
          multiline
          autoCapitalize="none"
        />

        {noName ? (
          <Text variant="caption" tone="bad">
            {tr('contacts:import.noNameColumn')}
          </Text>
        ) : null}

        {parsed.rows.length ? (
          <>
            <Text variant="body" weight="600">
              {tr('contacts:import.summary', { total: parsed.rows.length, good: good.length })}
            </Text>
            <Card padded={false}>
              {parsed.rows.slice(0, 200).map((r, i) => {
                const outcome = r.party ? outcomeOf(good.indexOf(r)) : undefined;
                const problems = r.problems.length ? r.problems : (outcome?.issues ?? []).map((x) => x.message ?? '');
                const status = !r.party ? 'invalid' : outcome?.status;
                return (
                  <ListRow
                    key={r.line}
                    title={r.party?.name ?? tr('contacts:import.line', { line: r.line })}
                    subtitle={problems.length ? problems.join(' · ') : [r.party?.taxId, r.party?.billingAddress.state, tr(`contacts:kind.${r.party?.kind ?? kind}`)].filter(Boolean).join(' · ')}
                    right={
                      status === 'invalid' ? (
                        <Badge label={tr('contacts:import.status.invalid')} tone="danger" size="sm" />
                      ) : status === 'duplicate' ? (
                        <Badge label={tr('contacts:import.status.duplicate')} tone="warning" size="sm" />
                      ) : status === 'created' ? (
                        <Badge label={tr('contacts:import.status.ready')} tone="success" size="sm" />
                      ) : null
                    }
                    divider={i < Math.min(parsed.rows.length, 200) - 1}
                  />
                );
              })}
            </Card>
            {parsed.rows.length > 200 ? (
              <Text variant="caption" tone="muted">
                {tr('contacts:import.more', { count: parsed.rows.length - 200 })}
              </Text>
            ) : null}
          </>
        ) : null}

        <View style={{ flexDirection: 'row', gap: t.spacing.md }}>
          <Button title={tr('contacts:import.check')} variant="secondary" onPress={() => void send(true)} loading={busy && !outcomes} disabled={busy || !good.length || good.length > 1000} style={{ flex: 1 }} />
          <Button
            title={tr('contacts:import.import', { count: willCreate })}
            onPress={() => void send(false)}
            loading={busy && !!outcomes}
            // Checked first, so the count on the button is what the server will create.
            disabled={busy || !outcomes || !willCreate}
            style={{ flex: 1 }}
          />
        </View>
        {good.length > 1000 ? (
          <Text variant="caption" tone="bad">
            {tr('contacts:import.tooMany')}
          </Text>
        ) : null}
      </ScrollView>
    </FormContainer>
  );
}
