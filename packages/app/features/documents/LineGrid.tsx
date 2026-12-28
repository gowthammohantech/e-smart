import React, { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, TextInput, View } from 'react-native';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { focusRing, type WebPressState } from '@esmart/ui/theme/interaction';
import { Text } from '@esmart/ui/components/Text';
import { Icon } from '@esmart/ui/components/Icon';
import { Menu, MenuItem, useMenuAnchor } from '@esmart/ui/components/Menu';
import { WEB_INPUT_RESET, stepNumberText } from '@esmart/ui/components/Field';
import { SelectSheet } from '@esmart/ui/components/pickers/SelectSheet';
import { ConfirmDialog } from '@esmart/ui/components/ConfirmDialog';
import type { DocumentLine, GstFlags, ItcEligibility, StockCondition, TaxCategory } from '@esmart/core/types';
import type { Money } from '@esmart/core/lib/money';
import { STOCK_CONDITIONS } from '@esmart/core/types';
import { calculateLine, gstForRate, shownCessRate } from '@esmart/core/domain/lineCalc';
import type { TaxContext } from '@esmart/core/domain/taxEngine';
import { formatMoney, formatPercent, sanitizeAmountInput, toAmountInput } from '@esmart/core/lib/format';
import { lineRateLabel } from './lineRate';
import { fromMajor, subtract, toMajor } from '@esmart/core/lib/money';
import { unitDecimals, unitShortName } from '@esmart/core/data/masters';
import { useCostCentres } from '../../store/books';
import { useItems } from '../../store/selectors';

type Col = 'name' | 'qty' | 'rate' | 'discount';

// Sized to fit the editor's main column (about 730px) with the item name taking the rest.
// The discount takes its % / currency dropdown beside the box, so it is the widest of the three.
// The quantity takes its - / + stepper; the tax keeps its rate and Incl. on one line.
const W = { no: 32, qty: 128, rate: 108, discount: 124, tax: 100, taxWithCess: 128, amount: 116, actions: 40, condition: 160 };
const ITEM_MIN = 100;
/** A debit note from an invoice shows the rate and the difference in it side by side, each a little narrower. */
const RATE_PAIR = 84;
const MIN_WIDTH = W.no + ITEM_MIN + W.qty + W.rate + W.discount + W.tax + W.amount + W.actions;
/** A stock-only sales return: the item, how many came back and in what condition. */
const STOCK_MIN_WIDTH = W.no + ITEM_MIN + W.qty + W.condition + W.actions;

/**
 * A desktop document's lines as an editable grid: name, quantity, rate and
 * discount type straight into the row; tax picks from a list; the ⋯ menu
 * opens the full line sheet (description, HSN, unit, inclusive tax) or
 * removes the line. Tab walks a row; Enter goes down a column, and from the
 * last line asks for a new one. Values are committed when a cell is left.
 */
export function LineGrid({
  lines,
  currency,
  taxContext,
  taxCategories,
  taxBlock,
  onUpdate,
  onRemove,
  onEdit,
  onChangeItem,
  maxQuantity,
  minQuantity,
  maxRateMinor,
  purchase = false,
  note = false,
  focusLine,
  stockOnly = false,
  readOnly = false,
  fullRate,
  billedRate,
  quantityLocked,
  taxLocked,
  stockOf,
  blankRows = [],
  onPickBlank,
  onRemoveBlank,
  focusBlank,
  warehouses,
  headerWarehouseId,
}: {
  lines: DocumentLine[];
  currency: string;
  taxContext: TaxContext;
  taxCategories: TaxCategory[];
  /** Why a rate can't be picked here (greyed, with the reason); unset offers every one. */
  taxBlock?: (c: TaxCategory) => { note?: { text: string; tone: 'muted' }; blocked?: string };
  onUpdate: (id: string, patch: Partial<DocumentLine>) => void;
  onRemove: (id: string) => void;
  /** Opens the full editor for a line. */
  onEdit: (line: DocumentLine) => void;
  /** A catalogue line's item, picked again: its name is a dropdown that opens the item picker. Unset, the name is plain text. */
  onChangeItem?: (line: DocumentLine) => void;
  /** A return or credit note can't take back more than its source line carried. */
  maxQuantity?: (line: DocumentLine) => number | undefined;
  /** A debit note's invoice item never goes below what the invoice carried. */
  minQuantity?: (line: DocumentLine) => number | undefined;
  /** A credit note gives back per unit at most what the invoice charged (minor units). */
  maxRateMinor?: (line: DocumentLine) => number | undefined;
  /** A purchase: each line also says reverse charge, capital goods and whether its credit can be claimed. */
  purchase?: boolean;
  /** A credit or debit note: the rate is the difference in rate. */
  note?: boolean;
  /** A line just added: its quantity takes the cursor (`at` tells one request from the next). */
  focusLine?: { id: string; at: number } | null;
  /** A stock-only sales return: quantities and the condition goods came back in, with no price or tax. */
  stockOnly?: boolean;
  /** Lines that can't change (a credit note made from a return): shown, not edited. */
  readOnly?: boolean;
  /** On a note, lines charged at a full rate rather than a difference in it (a debit note's new supply). */
  fullRate?: (line: DocumentLine) => boolean;
  /** A debit note from an invoice: the rate the invoice charged for the line's item, shown beside the difference. */
  billedRate?: (line: DocumentLine) => Money | undefined;
  /** Lines whose quantity is fixed (a debit note item's raise row once it has a new-supply row): shown, not edited. */
  quantityLocked?: (line: DocumentLine) => boolean;
  /** Lines whose tax is fixed (a debit note's invoice item, charged as the invoice charged it). */
  taxLocked?: (line: DocumentLine) => boolean;
  /** What the branch holds of a line's item, shown beside its HSN: out, low or how many. */
  stockOf?: (line: DocumentLine) => { text: string; tone: 'good' | 'warn' | 'bad' } | undefined;
  /**
   * Empty lines under the others, by id: an item dropdown and nothing else until an item is picked
   * in it, when the line it makes takes the row. They aren't lines of the document, so they count
   * in no total and aren't saved.
   */
  blankRows?: string[];
  /** An empty line's dropdown, opened: the item picker, to fill it. */
  onPickBlank?: (id: string) => void;
  onRemoveBlank?: (id: string) => void;
  /** An empty line just added: its dropdown takes the cursor, so Enter opens the picker. */
  focusBlank?: { id: string; at: number } | null;
  /** The warehouses a stock line may go to (WH-03), when there is more than one; unset shows none. */
  warehouses?: { value: string; label: string; description?: string }[];
  /** The document's warehouse, which a line without its own takes. */
  headerWarehouseId?: string | null;
}) {
  const t = useTheme();
  const { t: tr } = useTranslation(['sales', 'common', 'inventory']);
  const [taxFor, setTaxFor] = useState<DocumentLine | null>(null);
  const [conditionFor, setConditionFor] = useState<DocumentLine | null>(null);
  const [warehouseFor, setWarehouseFor] = useState<DocumentLine | null>(null);
  const warehouseOf = (line: DocumentLine) => warehouses?.find((w) => w.value === (line.warehouseId ?? headerWarehouseId));
  // A debit note from an invoice shows the rate and the difference in it side by side: one more column.
  // A little wider once a line carries cess, so "+ 100% cess" fits under the rate beside the arrow.
  const taxW = !stockOnly && lines.some((l) => shownCessRate(l)) ? W.taxWithCess : W.tax;
  const minWidth = stockOnly ? STOCK_MIN_WIDTH : MIN_WIDTH + (billedRate ? 2 * RATE_PAIR - W.rate : 0) + (taxW - W.tax);
  // An export (or SEZ supply) without tax: no line charges GST, whatever its item's rate. The rate
  // stays on the line, and shows again when the document is switched to with tax.
  const zeroRated = !!taxContext.zeroRated;
  const [itcFor, setItcFor] = useState<DocumentLine | null>(null);
  // A purchase line that isn't stock may carry its own cost centre (RULES 6.20); shown once there are centres.
  const [centreFor, setCentreFor] = useState<DocumentLine | null>(null);
  const centres = useCostCentres();
  const items = useItems();
  const ownCentre = (line: DocumentLine) => purchase && centres.length > 0 && !items.find((i) => i.id === line.itemId)?.trackInventory;
  const centreName = (id?: string) => (id ? (centres.find((c) => c.id === id)?.name ?? id) : undefined);
  // A flag changed on a line: sent as {} once plain again, so the server doesn't take the item's back.
  const setFlag = (line: DocumentLine, p: Partial<GstFlags>) => {
    const next: GstFlags = { ...line.gst, ...p };
    (Object.keys(next) as (keyof GstFlags)[]).forEach((k) => (next[k] === undefined || next[k] === false || (k === 'itcEligibility' && next[k] === 'eligible')) && delete next[k]);
    onUpdate(line.id, { gst: next });
  };
  // What a purchase line says beyond a plain creditable supply, under its name.
  const flagsOf = (line: DocumentLine) =>
    [
      line.gst?.reverseCharge && tr('inventory:gst.reverseCharge'),
      line.gst?.capitalGoods && tr('inventory:gst.capitalGoods'),
      line.gst?.itcEligibility && line.gst.itcEligibility !== 'eligible' && tr(`inventory:gst.itcOption.${line.gst.itcEligibility}`),
    ].filter(Boolean).join(' · ');
  // The grid's own width: inside the sideways scroller the rows would otherwise take their
  // natural width, and a long item name would push the totals and ⋯ out of view.
  const [boxWidth, setBoxWidth] = useState(0);
  // Cells are found by id: the grid is the desktop (web) editor's, and ids keep
  // the moves out of render, where refs may not be read.
  const gridId = useId().replace(/:/g, '');
  const cellId = (row: number, col: Col) => `${gridId}-${row}-${col}`;
  const focusCell = (row: number, col: Col) => (globalThis.document?.getElementById(cellId(row, col)) as HTMLElement | null)?.focus();
  // A line just added takes the cursor in its quantity, once it is in the grid and the picker has closed
  // (closing hands focus back to what opened it). Each request is acted on once.
  const focusedAt = useRef(0);
  useEffect(() => {
    if (!focusLine || focusLine.at === focusedAt.current) return;
    const row = lines.findIndex((l) => l.id === focusLine.id);
    if (row < 0) return;
    focusedAt.current = focusLine.at;
    const id = `${gridId}-${row}-qty`;
    setTimeout(() => {
      const el = globalThis.document?.getElementById(id) as HTMLInputElement | null;
      el?.focus();
      el?.select?.();
    }, 350);
  }, [focusLine, lines, gridId]);
  const blankFocusedAt = useRef(0);
  useEffect(() => {
    if (!focusBlank || focusBlank.at === blankFocusedAt.current || !blankRows.includes(focusBlank.id)) return;
    blankFocusedAt.current = focusBlank.at;
    (globalThis.document?.getElementById(`${gridId}-blank-${focusBlank.id}`) as HTMLElement | null)?.focus();
  }, [focusBlank, blankRows, gridId]);

  const onEnter = (row: number, col: Col) => {
    // Enter moves down the column; on the last line it stays put (Add item opens the picker, not Enter).
    if (row < lines.length - 1) focusCell(row + 1, col);
  };

  const headerCell = (label: string, width?: number, align: 'left' | 'right' = 'left') => (
    <View role="columnheader" style={[width ? { width } : { flex: 1, minWidth: ITEM_MIN }, { paddingHorizontal: 8, alignItems: align === 'right' ? 'flex-end' : 'flex-start' }]}>
      <Text variant="caption" tone="muted" weight="600" numberOfLines={1}>
        {label}
      </Text>
    </View>
  );

  return (
    <View
      style={{ backgroundColor: t.c.paper, borderRadius: t.radius.lg, borderWidth: 1, borderColor: t.c.line, overflow: 'hidden' }}
      onLayout={(e) => setBoxWidth(Math.round(e.nativeEvent.layout.width))}
    >
    {/* A narrow window scrolls the grid sideways rather than clipping its totals. */}
    <ScrollView horizontal contentContainerStyle={{ flexGrow: 1, minWidth }} showsHorizontalScrollIndicator>
    <View role="table" style={{ flexGrow: 1, width: boxWidth ? Math.max(minWidth, boxWidth - 2) : undefined }}>
      <View role="row" style={{ flexDirection: 'row', alignItems: 'center', minHeight: 36, backgroundColor: t.c.card2, borderBottomWidth: 1, borderBottomColor: t.c.line }}>
        {headerCell(tr('sales:grid.lineNo'), W.no)}
        {headerCell(tr('sales:line.itemOrService'))}
        {headerCell(tr('sales:line.quantity'), W.qty, 'right')}
        {stockOnly ? (
          headerCell(tr('sales:return.condition'), W.condition)
        ) : (
          <>
            {billedRate ? (
              <>
                {headerCell(tr('sales:line.rate'), RATE_PAIR, 'right')}
                {headerCell(tr('sales:line.rateDiff'), RATE_PAIR, 'right')}
              </>
            ) : (
              headerCell(tr(note ? 'sales:line.rateDiff' : 'sales:line.rate'), W.rate, 'right')
            )}
            {headerCell(tr('sales:line.discount'), W.discount, 'right')}
            {headerCell(tr('sales:line.tax'), taxW)}
            {headerCell(tr('sales:line.lineTotal'), W.amount, 'right')}
          </>
        )}
        <View role="columnheader" aria-label={tr('common:table.actions')} style={{ width: W.actions }} />
      </View>

      {lines.map((line, row) => {
        const calc = calculateLine(line, currency, taxContext);
        const lineTotal = subtract(calc.gross, calc.discount);
        const max = maxQuantity?.(line);
        const min = minQuantity?.(line);
        const maxRate = maxRateMinor?.(line);
        // Within what the note allows: no more than its invoice carried (a credit note), no less (a debit note).
        const bounded = (q: number) => Math.max(min ?? 0, max !== undefined ? Math.min(q, max) : q);
        // A debit note's new-supply row of an invoice item goes when its quantity is taken to 0; an item the
        // invoice didn't carry stops at 1, and is removed from its menu.
        const dropsAtZero = !!billedRate?.(line) && !!fullRate?.(line);
        const stock = stockOf?.(line);
        const n = row + 1;
        const label = (column: string) => tr('sales:grid.cellLabel', { column, n });
        return (
          <View
            key={line.id}
            role="row"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              // Room above and below, so a line's item and the HSN under it don't sit on the rules.
              minHeight: 52,
              paddingVertical: 8,
              borderBottomWidth: row < lines.length - 1 || blankRows.length > 0 ? 1 : 0,
              borderBottomColor: t.c.line,
            }}
          >
            <View role="cell" style={{ width: W.no, paddingHorizontal: 8 }}>
              <Text variant="caption" tone="muted" style={{ fontVariant: ['tabular-nums'] }}>
                {n}
              </Text>
            </View>
            <View role="cell" style={{ flex: 1, minWidth: ITEM_MIN, paddingHorizontal: 4, gap: 4 }}>
              {/* A catalogue line takes its name from the item, as in the line editor; only a one-off line types one. */}
              {line.itemId && !readOnly && onChangeItem ? (
                <ItemCell name={line.name} label={label(tr('sales:line.itemOrService'))} hint={tr('sales:editor.changeItem')} onPress={() => onChangeItem(line)} />
              ) : line.itemId || readOnly ? (
                <Text
                  variant="small"
                  numberOfLines={1}
                  accessibilityLabel={`${label(tr('sales:line.itemOrService'))}: ${line.name}`}
                  style={{ paddingHorizontal: 7, lineHeight: 32 }}
                >
                  {line.name}
                </Text>
              ) : (
                <GridInput
                  id={cellId(row, 'name')}
                  value={line.name}
                  label={label(tr('sales:line.itemOrService'))}
                  invalid={!line.name.trim()}
                  onCommit={(v) => v.trim() && v.trim() !== line.name && onUpdate(line.id, { name: v.trim() })}
                  onEnter={() => onEnter(row, 'name')}
                  placeholder={tr('sales:editor.untitledLine')}
                />
              )}
              {line.hsnCode ? (
                <Text variant="micro" tone="muted" style={{ paddingHorizontal: 6 }} numberOfLines={1}>
                  {`HSN ${line.hsnCode}`}
                </Text>
              ) : null}
              {note && fullRate?.(line) ? (
                <Text variant="micro" tone="primary" style={{ paddingHorizontal: 6 }} numberOfLines={1}>
                  {tr('sales:line.atFullRate')}
                </Text>
              ) : null}
              {purchase && flagsOf(line) ? (
                <Text variant="micro" tone="primary" style={{ paddingHorizontal: 6 }} numberOfLines={1}>
                  {flagsOf(line)}
                </Text>
              ) : null}
              {ownCentre(line) && line.costCentreId ? (
                <Text variant="micro" tone="muted" style={{ paddingHorizontal: 6 }} numberOfLines={1}>
                  {centreName(line.costCentreId)}
                </Text>
              ) : null}
              {/* Where this line's goods go in or out: the document's warehouse unless the line has its own. */}
              {warehouses && line.itemId ? (
                <Pressable
                  onPress={readOnly ? undefined : () => setWarehouseFor(line)}
                  disabled={readOnly}
                  accessibilityRole="button"
                  accessibilityLabel={`${label(tr('sales:line.warehouse'))}: ${warehouseOf(line)?.label ?? tr('sales:line.pickWarehouse')}`}
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 6, alignSelf: 'flex-start' }}
                >
                  <Icon name="warehouse" size={12} color={line.warehouseId && line.warehouseId !== headerWarehouseId ? t.c.primary : t.c.muted} />
                  <Text variant="micro" tone={line.warehouseId && line.warehouseId !== headerWarehouseId ? 'primary' : 'muted'} numberOfLines={1}>
                    {warehouseOf(line)?.description ?? tr('sales:line.pickWarehouse')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
            <View role="cell" style={{ width: W.qty, paddingHorizontal: 4, gap: 3 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
              {readOnly || quantityLocked?.(line) ? (
                <ReadCell text={`${line.quantity} ${unitShortName(line.unit)}`} label={label(tr('sales:line.quantity'))} />
              ) : (
              <>
              <View style={{ flex: 1 }}>
              <GridInput
                id={cellId(row, 'qty')}
                // A line just put on has no quantity yet: an empty box, not a 0.
                value={line.quantity ? String(line.quantity) : ''}
                label={label(tr('sales:line.quantity'))}
                numeric
                sanitize={(v) => decimalInput(v, unitDecimals(line.unit))}
                invalid={line.quantity <= 0}
                onCommit={(v) => {
                  const q = Number(v);
                  if (!Number.isFinite(q) || q < 0) return;
                  if (q === 0) {
                    if (dropsAtZero) onRemove(line.id);
                    return;
                  }
                  const next = bounded(q);
                  if (next !== line.quantity) onUpdate(line.id, { quantity: next });
                }}
                onEnter={() => onEnter(row, 'qty')}
                // Up / Down by one, as the arrows beside it: never below 1 by the keyboard, nor past what's allowed.
                step={(text, delta) => {
                  const q = Number(text) || 0;
                  const next = Number((q + delta).toFixed(unitDecimals(line.unit)));
                  if (next <= 0 || (max !== undefined && delta > 0 && q >= max) || (min !== undefined && delta < 0 && q <= min)) return undefined;
                  return String(bounded(next));
                }}
              />
              </View>
              {/* Small changes by mouse: up / down by one, never below 1 or past what's allowed. Mouse
                  only: out of the Tab order, so Tab goes from the quantity straight to the rate. */}
              <View style={{ gap: 1 }}>
                {([['chevron-up', 1, 'sales:grid.increaseQuantity'], ['chevron-down', -1, 'sales:grid.decreaseQuantity']] as const).map(([icon, delta, key]) => {
                  const dec = unitDecimals(line.unit);
                  const next = Number((line.quantity + delta).toFixed(dec));
                  const blocked = (next <= 0 && !dropsAtZero) || (max !== undefined && delta > 0 && line.quantity >= max) || (min !== undefined && delta < 0 && line.quantity <= min);
                  return (
                    <Pressable
                      key={icon}
                      disabled={blocked}
                      // tabIndex, not focusable: react-native-web's Pressable sets its own tab index, which
                      // overrides focusable; only a tabIndex given to it is kept.
                      tabIndex={-1}
                      onPress={() => (next <= 0 ? onRemove(line.id) : onUpdate(line.id, { quantity: bounded(next) }))}
                      accessibilityRole="button"
                      accessibilityLabel={label(tr(key))}
                      hitSlop={2}
                      style={({ pressed }) => ({ width: 18, height: 15, alignItems: 'center', justifyContent: 'center', borderRadius: 3, backgroundColor: t.c.card2, opacity: blocked ? 0.35 : pressed ? 0.6 : 1 })}
                    >
                      <Icon name={icon} size={13} color={t.c.text} />
                    </Pressable>
                  );
                })}
              </View>
              {/* The unit rides along with the quantity it counts, rather than taking a column. */}
              {/* A set width, so the arrows stand in one line down the column whatever the unit (Kg, Pcs, Nos). */}
              <Text variant="micro" tone="muted" numberOfLines={1} style={{ width: 34 }}>
                {unitShortName(line.unit)}
              </Text>
              </>
              )}
            </View>
            {/* What the branch holds of the item, under how many this line takes. */}
            {stock ? (
              <Text variant="micro" tone={stock.tone} numberOfLines={2} style={{ paddingHorizontal: 6 }}>
                {stock.text}
              </Text>
            ) : null}
            </View>
            {stockOnly ? (
              <View role="cell" style={{ width: W.condition, paddingHorizontal: 4 }}>
                <Pressable
                  onPress={() => setConditionFor(line)}
                  disabled={readOnly}
                  accessibilityRole="button"
                  accessibilityLabel={`${label(tr('sales:return.condition'))}: ${tr(`sales:return.conditionOption.${line.stockCondition ?? 'good'}`)}`}
                  style={(state) => [
                    { flexDirection: 'row', alignItems: 'center', gap: 4, height: 32, paddingHorizontal: 6, borderRadius: t.radius.sm, borderWidth: 1, borderColor: (state as WebPressState).hovered ? t.c.inputBorder : 'transparent' },
                    focusRing(t, (state as WebPressState).focused),
                  ]}
                >
                  <Text variant="small" numberOfLines={1} style={{ flex: 1 }} tone={(line.stockCondition ?? 'good') === 'good' ? undefined : 'warn'}>
                    {tr(`sales:return.conditionOption.${line.stockCondition ?? 'good'}`)}
                  </Text>
                  {readOnly ? null : <Icon name="chevron-down" size={12} color={t.c.muted} />}
                </Pressable>
              </View>
            ) : readOnly ? (
              <>
                <View role="cell" style={{ width: W.rate, paddingHorizontal: 4 }}>
                  <ReadCell text={formatMoney(line.unitPrice)} label={label(tr('sales:line.rate'))} align="right" />
                </View>
                <View role="cell" style={{ width: W.discount, paddingHorizontal: 4 }}>
                  <ReadCell
                    text={line.discountValue ? (line.discountMode === 'percent' ? formatPercent(line.discountValue) : formatMoney(fromMajor(String(line.discountValue), currency))) : '—'}
                    label={label(tr('sales:line.discount'))}
                    align="right"
                  />
                </View>
                <View role="cell" style={{ width: taxW, paddingHorizontal: 4 }}>
                  <ReadCell text={zeroRated ? formatPercent(0) : lineRateLabel(line)} label={label(tr('sales:line.tax'))} />
                </View>
                <View role="cell" style={{ width: W.amount, paddingHorizontal: 8, alignItems: 'flex-end' }}>
                  <Text variant="small" weight="600" style={{ fontVariant: ['tabular-nums'] }} numberOfLines={1}>
                    {formatMoney(lineTotal)}
                  </Text>
                </View>
              </>
            ) : (
            <>
            {(() => {
              const full = !!fullRate?.(line);
              const input = (
                <GridInput
                  id={cellId(row, 'rate')}
                  value={line.unitPrice.minor ? String(toMajor(line.unitPrice)) : ''}
                  label={label(tr(note && !full ? 'sales:line.rateDiff' : 'sales:line.rate'))}
                  numeric
                  sanitize={(v) => sanitizeAmountInput(v, currency)}
                  invalid={line.unitPrice.minor <= 0}
                  placeholder="0"
                  onCommit={(v) => {
                    const typed = fromMajor(v || '0', currency);
                    // A credit note gives back per unit no more than the invoice charged.
                    const price = maxRate !== undefined && typed.minor > maxRate ? { ...typed, minor: maxRate } : typed;
                    if (price.minor !== line.unitPrice.minor) onUpdate(line.id, { unitPrice: price });
                  }}
                  onEnter={() => onEnter(row, 'rate')}
                  // Up / Down by one, never below 0 nor past what the invoice charged.
                  step={(text, delta) => stepNumberText(text, delta, maxRate !== undefined ? toMajor({ ...line.unitPrice, minor: maxRate }) : undefined)}
                />
              );
              if (!billedRate) return <View role="cell" style={{ width: W.rate, paddingHorizontal: 4 }}>{input}</View>;
              // A debit note from an invoice: the rate raised on what was billed is typed as its difference, the
              // invoice's rate beside it, fixed; new supply is typed at its rate, with no difference to give.
              const billed = billedRate(line);
              return (
                <>
                  <View role="cell" style={{ width: RATE_PAIR, paddingHorizontal: 4 }}>
                    {full ? input : <ReadCell text={billed ? toAmountInput(billed) : '—'} label={label(tr('sales:line.rate'))} align="right" />}
                  </View>
                  <View role="cell" style={{ width: RATE_PAIR, paddingHorizontal: 4 }}>
                    {full ? <ReadCell text="—" label={label(tr('sales:line.rateDiff'))} align="right" /> : input}
                  </View>
                </>
              );
            })()}
            <View role="cell" style={{ width: W.discount, paddingHorizontal: 4, flexDirection: 'row', alignItems: 'center', gap: 2 }}>
              <View style={{ flex: 1 }}>
                <GridInput
                  id={cellId(row, 'discount')}
                  value={line.discountValue ? String(line.discountValue) : ''}
                  label={label(tr('sales:line.discount'))}
                  numeric
                  sanitize={(v) => decimalInput(v, 2)}
                  placeholder="0"
                  // Red only for a discount that wipes out a line with a quantity and a rate, not an empty one on a new line.
                  invalid={line.discountValue > 0 && line.quantity > 0 && line.unitPrice.minor > 0 && calc.taxable.minor <= 0}
                  onCommit={(v) => {
                    const d = Number(v) || 0;
                    if (d !== line.discountValue) onUpdate(line.id, { discountValue: d });
                  }}
                  onEnter={() => onEnter(row, 'discount')}
                  // Up / Down by one, never below 0 nor past 100%.
                  step={(text, delta) => stepNumberText(text, delta, line.discountMode === 'percent' ? 100 : undefined)}
                />
              </View>
              <DiscountModeMenu
                mode={line.discountMode}
                currency={currency}
                label={tr('sales:grid.discountMode', { mode: line.discountMode === 'percent' ? '%' : currency, n })}
                onChange={(m) => m !== line.discountMode && onUpdate(line.id, { discountMode: m })}
              />
            </View>
            <View role="cell" style={{ width: taxW, paddingHorizontal: 4 }}>
              <Pressable
                onPress={() => setTaxFor(line)}
                // Without tax on an export, there is no rate to pick. A service following the highest rate
                // has it set for it, and can still be given another by hand.
                disabled={!!line.gst?.reimbursement || zeroRated || !!taxLocked?.(line)}
                accessibilityRole="button"
                accessibilityLabel={`${label(tr('sales:line.tax'))}: ${zeroRated ? `${formatPercent(0)}, ${tr('sales:line.zeroRatedShort')}` : lineRateLabel(line)}`}
                style={(state) => [
                  {
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 2,
                    // Grows for the line under the rate (its cess, or "No GST (export)").
                    minHeight: 32,
                    paddingHorizontal: 6,
                    borderRadius: t.radius.sm,
                    borderWidth: 1,
                    borderColor: (state as WebPressState).hovered && !zeroRated ? t.c.inputBorder : 'transparent',
                    // Nothing to pick: no hand cursor, no edge on hover.
                    ...(zeroRated ? ({ cursor: 'default' } as object) : null),
                  },
                  focusRing(t, (state as WebPressState).focused),
                ]}
              >
                <View style={{ flex: 1 }}>
                  <Text variant="small" numberOfLines={1} style={{ fontVariant: ['tabular-nums'] }}>
                    {formatPercent(zeroRated ? 0 : line.taxRate)}
                  </Text>
                  {zeroRated ? (
                    <Text variant="micro" tone="muted" numberOfLines={1}>
                      {tr('sales:line.zeroRatedShort')}
                    </Text>
                  ) : shownCessRate(line) ? (
                    // The cess under the rate, in full: "+ 40% cess".
                    <Text variant="micro" tone="muted" numberOfLines={1} style={{ fontVariant: ['tabular-nums'] }}>
                      {tr('sales:line.plusCess', { cess: formatPercent(shownCessRate(line)) })}
                    </Text>
                  ) : null}
                </View>
                {line.taxInclusive && !zeroRated ? (
                  <Text variant="micro" tone="primary" weight="600" numberOfLines={1} style={{ flexShrink: 0 }}>
                    {tr('sales:editor.inclusive')}
                  </Text>
                ) : null}
                <Icon name={zeroRated || taxLocked?.(line) ? 'lock-outline' : 'chevron-down'} size={12} color={t.c.muted} />
              </Pressable>
            </View>
            <View role="cell" style={{ width: W.amount, paddingHorizontal: 8, alignItems: 'flex-end' }}>
              <Text variant="small" weight="600" style={{ fontVariant: ['tabular-nums'] }} numberOfLines={1}>
                {formatMoney(lineTotal)}
              </Text>
            </View>
            </>
            )}
            <View role="cell" style={{ width: W.actions, alignItems: 'center' }}>
              {readOnly ? null : (
              <LineMenu
                label={tr('sales:grid.lineActions', { n })}
                name={line.name}
                onEdit={() => onEdit(line)}
                onRemove={() => onRemove(line.id)}
                gstItems={
                  purchase && !line.gst?.reimbursement && (line.gst?.supplyType ?? 'taxable') === 'taxable'
                    ? [
                        { icon: line.gst?.reverseCharge ? 'checkbox-marked-outline' : 'checkbox-blank-outline', label: tr('inventory:gst.reverseCharge'), onPress: () => setFlag(line, { reverseCharge: !line.gst?.reverseCharge }) },
                        { icon: line.gst?.capitalGoods ? 'checkbox-marked-outline' : 'checkbox-blank-outline', label: tr('inventory:gst.capitalGoods'), onPress: () => setFlag(line, { capitalGoods: !line.gst?.capitalGoods }) },
                        { icon: 'cash-refund', label: `${tr('inventory:gst.itc')}: ${tr(`inventory:gst.itcOption.${line.gst?.itcEligibility ?? 'eligible'}`)}`, onPress: () => setItcFor(line) },
                        ...(ownCentre(line) ? [{ icon: 'sitemap-outline', label: `${tr('sales:line.costCentre')}: ${centreName(line.costCentreId) ?? tr('sales:line.costCentreBill')}`, onPress: () => setCentreFor(line) }] : []),
                      ]
                    : ownCentre(line)
                      ? [{ icon: 'sitemap-outline', label: `${tr('sales:line.costCentre')}: ${centreName(line.costCentreId) ?? tr('sales:line.costCentreBill')}`, onPress: () => setCentreFor(line) }]
                      : undefined
                }
              />
              )}
            </View>
          </View>
        );
      })}

      {blankRows.map((id, i) => {
        const n = lines.length + i + 1;
        return (
          <View
            key={id}
            role="row"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              minHeight: 52,
              paddingVertical: 8,
              borderBottomWidth: i < blankRows.length - 1 ? 1 : 0,
              borderBottomColor: t.c.line,
            }}
          >
            <View role="cell" style={{ width: W.no, paddingHorizontal: 8 }}>
              <Text variant="caption" tone="muted" style={{ fontVariant: ['tabular-nums'] }}>
                {n}
              </Text>
            </View>
            <View role="cell" style={{ flex: 1, minWidth: ITEM_MIN, paddingHorizontal: 4 }}>
              <ItemCell
                id={`${gridId}-blank-${id}`}
                name=""
                placeholder={tr('sales:editor.pickItem')}
                label={tr('sales:grid.cellLabel', { column: tr('sales:line.itemOrService'), n })}
                hint={tr('sales:editor.pickItem')}
                onPress={() => onPickBlank?.(id)}
              />
            </View>
            {/* The other cells wait for the item: its quantity, rate and tax come with it. */}
            <View style={{ width: stockOnly ? W.qty + W.condition : W.qty + (billedRate ? 2 * RATE_PAIR : W.rate) + W.discount + taxW + W.amount }} />
            <View role="cell" style={{ width: W.actions, alignItems: 'center' }}>
              <Pressable
                onPress={() => onRemoveBlank?.(id)}
                accessibilityRole="button"
                accessibilityLabel={tr('sales:grid.removeRow', { n })}
                {...({ title: tr('sales:grid.removeRow', { n }) } as object)}
                style={(state) => [
                  {
                    width: 30,
                    height: 30,
                    borderRadius: t.radius.sm,
                    alignItems: 'center',
                    justifyContent: 'center',
                    backgroundColor: (state as WebPressState).hovered ? t.c.card2 : 'transparent',
                  },
                  focusRing(t, (state as WebPressState).focused),
                ]}
              >
                <Icon name="close" size={18} color={t.c.muted} />
              </Pressable>
            </View>
          </View>
        );
      })}

    </View>
    </ScrollView>
      <View style={{ paddingHorizontal: 12, paddingVertical: 8, borderTopWidth: 1, borderTopColor: t.c.line, backgroundColor: t.c.card2 }}>
        <Text variant="micro" tone="muted">
          {readOnly ? tr('sales:return.linesFromReturn') : stockOnly ? tr('sales:return.conditionHint') : tr('sales:grid.enterHint')}
        </Text>
      </View>

      {warehouses ? (
        <SelectSheet
          visible={!!warehouseFor}
          onClose={() => setWarehouseFor(null)}
          title={tr('sales:line.warehouse')}
          options={warehouses}
          value={warehouseFor?.warehouseId ?? headerWarehouseId ?? ''}
          onSelect={(id) => {
            // The document's own warehouse: the line follows it again.
            if (warehouseFor) onUpdate(warehouseFor.id, { warehouseId: id === headerWarehouseId ? undefined : id });
            setWarehouseFor(null);
          }}
          searchable={warehouses.length > 8}
        />
      ) : null}

      <SelectSheet
        visible={!!conditionFor}
        onClose={() => setConditionFor(null)}
        title={tr('sales:return.condition')}
        options={STOCK_CONDITIONS.map((c) => ({ value: c, label: tr(`sales:return.conditionOption.${c}`), description: tr(`sales:return.conditionHelp.${c}`) }))}
        value={conditionFor?.stockCondition ?? 'good'}
        onSelect={(v) => {
          if (conditionFor) onUpdate(conditionFor.id, { stockCondition: v as StockCondition });
          setConditionFor(null);
        }}
        searchable={false}
      />

      <SelectSheet
        visible={!!taxFor}
        onClose={() => setTaxFor(null)}
        title={tr('sales:line.tax')}
        options={taxCategories.map((c) => ({ value: c.id, label: c.name, trailing: formatPercent(c.rate), ...(c.id === taxFor?.taxCategoryId ? {} : taxBlock?.(c)) }))}
        value={taxFor?.taxCategoryId ?? ''}
        onSelect={(id) => {
          const cat = taxCategories.find((c) => c.id === id);
          // The supply type moves with the rate: a nil-rated item's line given 18% is taxed at 18%.
          if (taxFor && cat) onUpdate(taxFor.id, { taxCategoryId: cat.id, taxRate: cat.rate, gst: gstForRate(taxFor.gst, cat) });
          setTaxFor(null);
        }}
      />
      <SelectSheet
        visible={!!itcFor}
        onClose={() => setItcFor(null)}
        title={tr('inventory:gst.itc')}
        options={(['eligible', 'blocked', 'ineligible'] as ItcEligibility[]).map((s) => ({ value: s, label: tr(`inventory:gst.itcOption.${s}`), description: tr(`inventory:gst.itcOptionHint.${s}`) }))}
        value={itcFor?.gst?.itcEligibility ?? 'eligible'}
        onSelect={(v) => {
          if (itcFor) setFlag(itcFor, { itcEligibility: v as ItcEligibility });
          setItcFor(null);
        }}
        searchable={false}
      />
      <SelectSheet
        visible={!!centreFor}
        onClose={() => setCentreFor(null)}
        title={tr('sales:line.costCentre')}
        options={[{ value: '', label: tr('sales:line.costCentreBill') }, ...centres.map((c) => ({ value: c.id, label: c.category ? `${c.name} · ${c.category}` : c.name }))]}
        value={centreFor?.costCentreId ?? ''}
        onSelect={(v) => {
          if (centreFor) onUpdate(centreFor.id, { costCentreId: v || undefined });
          setCentreFor(null);
        }}
      />
    </View>
  );
}

/** A value shown in a cell that can't be edited here. */
function ReadCell({ text, label, align = 'left' }: { text: string; label: string; align?: 'left' | 'right' }) {
  return (
    <Text variant="small" numberOfLines={1} accessibilityLabel={`${label}: ${text}`} style={{ paddingHorizontal: 7, lineHeight: 32, textAlign: align, fontVariant: ['tabular-nums'], flex: 1 }}>
      {text}
    </Text>
  );
}

/**
 * A catalogue line's item as a dropdown: tinted and underlined like the cells typed into beside it,
 * with ▾ to say it opens a list. Clicked (or Enter / Space on it), the item picker opens to swap it.
 * An empty line's has no name yet: it shows `placeholder`, and its pick fills the line.
 */
function ItemCell({ id, name, placeholder, label, hint, onPress }: { id?: string; name: string; placeholder?: string; label: string; hint: string; onPress: () => void }) {
  const t = useTheme();
  return (
    <Pressable
      {...({ id } as object)}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={name ? `${label}: ${name}` : label}
      accessibilityHint={hint}
      {...({ title: hint } as object)}
      style={(state) => {
        const { hovered, pressed, focused } = state as WebPressState;
        const lit = hovered || pressed || focused;
        return [
          {
            height: 32,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 4,
            paddingLeft: 6,
            paddingRight: 4,
            borderRadius: t.radius.sm,
            borderWidth: 1,
            borderColor: lit ? t.c.primary : 'transparent',
            borderBottomColor: lit ? t.c.primary : t.c.lineStrong,
            backgroundColor: lit ? t.c.paper : t.c.card2,
          } as const,
          focusRing(t, focused),
        ];
      }}
    >
      {(state) => (
        <>
          <Text variant="small" tone={name ? undefined : 'muted'} numberOfLines={1} style={{ flex: 1, minWidth: 0 }}>
            {name || placeholder}
          </Text>
          <Icon name="chevron-down" size={16} color={(state as WebPressState).hovered ? t.c.primary : t.c.muted} />
        </>
      )}
    </Pressable>
  );
}

/** Digits and one decimal point, with at most `decimals` places (none for a whole-number unit). */
function decimalInput(raw: string, decimals: number): string {
  const cleaned = raw.replace(/[^0-9.]/g, '');
  const [whole, ...rest] = cleaned.split('.');
  if (!decimals || !rest.length) return decimals ? cleaned.replace(/\.(?=.*\.)/g, '') : whole;
  return `${whole}.${rest.join('').slice(0, decimals)}`;
}

/**
 * One editable cell. It keeps its own text while focused and hands the value
 * over when left (or on Enter), so a half-typed number never reaches the totals.
 */
function GridInput({
  value,
  label,
  onCommit,
  onEnter,
  numeric,
  sanitize,
  invalid,
  placeholder,
  id,
  step,
}: {
  value: string;
  label: string;
  onCommit: (text: string) => void;
  onEnter: () => void;
  /** Up / Down arrow keys: the text one step up or down from what's in the box, or undefined to stay put. */
  step?: (text: string, delta: 1 | -1) => string | undefined;
  numeric?: boolean;
  /** Cleans what's typed: digits, one point and so many decimals, say. */
  sanitize?: (text: string) => string;
  invalid?: boolean;
  placeholder?: string;
  id: string;
}) {
  const t = useTheme();
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? value;
  const commit = () => {
    if (draft !== null) onCommit(draft);
    setDraft(null);
  };
  return (
    <TextInput
      id={id}
      value={shown}
      onChangeText={(v) => {
        const clean = sanitize ? sanitize(v) : v;
        setDraft(clean);
        // A number goes on the line as it is typed, so the line total and the bill's total move with it;
        // the text stays as typed until the cell is left.
        if (numeric) onCommit(clean);
      }}
      onKeyPress={
        step
          ? (e: { nativeEvent: { key: string }; preventDefault?: () => void }) => {
              const key = e.nativeEvent.key;
              if (key !== 'ArrowUp' && key !== 'ArrowDown') return;
              // Not the caret to the start or end of the text.
              e.preventDefault?.();
              const next = step(shown, key === 'ArrowUp' ? 1 : -1);
              if (next === undefined || next === shown) return;
              setDraft(next);
              onCommit(next);
            }
          : undefined
      }
      onFocus={() => setDraft(value)}
      onBlur={commit}
      onSubmitEditing={() => {
        commit();
        onEnter();
      }}
      blurOnSubmit={false}
      keyboardType={numeric ? 'decimal-pad' : 'default'}
      // No browser suggestions of what was typed before (a past quantity, rate or name) over the grid.
      autoComplete="off"
      autoCorrect={false}
      accessibilityLabel={label}
      aria-invalid={invalid || undefined}
      // A number cell is right-aligned, so an empty one's caret sits after its placeholder ("0|"):
      // focused, the placeholder goes and the caret stands alone where the figure will be typed.
      placeholder={numeric && draft !== null ? undefined : placeholder}
      placeholderTextColor={t.c.muted}
      selectTextOnFocus
      style={{
        height: 32,
        paddingHorizontal: 6,
        borderRadius: t.radius.sm,
        borderWidth: 1,
        // At rest a soft tint with an underline says "type here" without boxing every cell;
        // focused, it becomes a full field.
        borderColor: invalid ? t.c.bad : draft !== null ? t.c.primary : 'transparent',
        borderBottomColor: invalid ? t.c.bad : draft !== null ? t.c.primary : t.c.lineStrong,
        backgroundColor: draft !== null ? t.c.paper : t.c.card2,
        color: t.c.text,
        fontSize: t.fontSize.small,
        textAlign: numeric ? 'right' : 'left',
        fontVariant: numeric ? ['tabular-nums'] : undefined,
        ...WEB_INPUT_RESET,
      }}
    />
  );
}

/** The discount's kind, % or the currency, picked from a list. */
function DiscountModeMenu({ mode, currency, label, onChange }: { mode: DocumentLine['discountMode']; currency: string; label: string; onChange: (mode: DocumentLine['discountMode']) => void }) {
  const t = useTheme();
  const { setAnchor, rect, open, close, visible } = useMenuAnchor();
  const pick = (m: DocumentLine['discountMode']) => {
    close();
    onChange(m);
  };
  return (
    <>
      <Pressable
        ref={setAnchor}
        onPress={open}
        accessibilityRole="button"
        accessibilityLabel={label}
        aria-haspopup="menu"
        aria-expanded={visible}
        style={(state) => [
          {
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 2,
            // As tall as the discount input beside it, and as wide for % as for a currency
            // code, so every row's discount box is the same size.
            height: 32,
            width: 52,
            borderRadius: t.radius.sm,
            borderWidth: 1,
            // The arrow says it is a list; the edge only shows on hover, as on the tax beside it.
            borderColor: (state as WebPressState).hovered || visible ? t.c.inputBorder : 'transparent',
          },
          focusRing(t, (state as WebPressState).focused),
        ]}
      >
        <Text variant="caption" weight="600">
          {mode === 'percent' ? '%' : currency}
        </Text>
        <Icon name="chevron-down" size={12} color={t.c.muted} />
      </Pressable>
      <Menu anchor={rect} onClose={close} align="right" width={120}>
        <MenuItem label="%" selected={mode === 'percent'} onPress={() => pick('percent')} />
        <MenuItem label={currency} selected={mode === 'amount'} onPress={() => pick('amount')} />
      </Menu>
    </>
  );
}

/** A line's ⋯ button: the full editor, or remove. */
function LineMenu({ label, name, onEdit, onRemove, gstItems }: { label: string; name?: string; onEdit: () => void; onRemove: () => void; gstItems?: { icon: string; label: string; onPress: () => void }[] }) {
  const t = useTheme();
  const { t: tr } = useTranslation(['sales']);
  const { setAnchor, rect, open, close, visible } = useMenuAnchor();
  // Removing a line asks first: it takes its quantity, rate and discount with it.
  const [confirmRemove, setConfirmRemove] = useState(false);
  return (
    <>
      <Pressable
        ref={setAnchor}
        onPress={open}
        accessibilityRole="button"
        accessibilityLabel={label}
        aria-haspopup="menu"
        aria-expanded={visible}
        style={(state) => [
          {
            width: 30,
            height: 30,
            borderRadius: t.radius.sm,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: (state as WebPressState).hovered || visible ? t.c.card2 : 'transparent',
          },
          focusRing(t, (state as WebPressState).focused),
        ]}
      >
        <Icon name="dots-horizontal" size={18} color={t.c.muted} />
      </Pressable>
      <Menu anchor={rect} onClose={close} align="right" width={gstItems ? 260 : 200}>
        <MenuItem
          icon="pencil-outline"
          label={tr('sales:grid.moreDetails')}
          onPress={() => {
            close();
            onEdit();
          }}
        />
        {gstItems?.map((g) => (
          <MenuItem
            key={g.label}
            icon={g.icon as never}
            label={g.label}
            onPress={() => {
              close();
              g.onPress();
            }}
          />
        ))}
        <MenuItem
          icon="trash-can-outline"
          label={tr('sales:line.remove')}
          destructive
          onPress={() => {
            close();
            setConfirmRemove(true);
          }}
        />
      </Menu>
      <ConfirmDialog
        visible={confirmRemove}
        title={tr('sales:line.removeTitle')}
        message={tr('sales:line.removeMessage', { name: name || tr('sales:editor.untitledLine') })}
        confirmLabel={tr('sales:line.remove')}
        destructive
        icon="trash-can-outline"
        onCancel={() => setConfirmRemove(false)}
        onConfirm={() => {
          setConfirmRemove(false);
          onRemove();
        }}
      />
    </>
  );
}
