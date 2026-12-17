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
  return { kinds, check };
}
/** A sample of the sheet: every column it reads, named as spreadsheets have them (in English in every language), and one record. */
// Opening Balance and Dr/Cr left out for now, as on the contact form; to bring back later.
// columns: [..., 'Country', 'Opening Balance', 'Dr/Cr', 'Credit Limit', ...], row: [..., 'India', '12500', 'Dr', '50000', ...]
const SAMPLE: ImportSample = {
  columns: ['Name', 'Display Name', 'Code', 'Type', 'GSTIN', 'PAN', 'Email', 'Phone', 'Address', 'Address 2', 'City', 'State', 'PIN Code', 'Country', 'Credit Limit', 'Credit Days', 'Notes'],
  row: ['Murugan Traders', 'Murugan', 'CUS-001', 'Customer', '33AAACM1234A1ZF', 'AAACM1234A', 'accounts@murugan.in', '9840012345', '12 Anna Salai', 'Teynampet', 'Chennai', 'Tamil Nadu', '600018', 'India', '50000', '30', 'Pays by cheque'],
};
const SAMPLE_CSV = [SAMPLE.columns.join(','), SAMPLE.row.join(',')].join('\n');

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
  const { kinds, check } = useImportKinds();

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
      title={tr('contacts:import.title')}
      hint={tr('contacts:import.fileHint')}
      accept={['.csv']}
      fields={fields}
      detect={detect}
      toRecords={toRecords}
      columns={columns}
      maxRecords={1000}
      sample={SAMPLE}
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
        toast.show(tr('contacts:import.done', { count: res.created ?? 0 }), 'success', { icon: 'account-check-outline', detail: tr('contacts:import.skipped', { count: records.length - (res.created ?? 0) }) });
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
  const { kinds, check } = useImportKinds();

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
        toast.show(tr('contacts:import.done', { count: data.created ?? 0 }), 'success', { icon: 'account-check-outline', detail: tr('contacts:import.skipped', { count: parsed.rows.length - (data.created ?? 0) }) });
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
        <SampleSheet sample={SAMPLE} />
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
          placeholder={SAMPLE_CSV}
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
