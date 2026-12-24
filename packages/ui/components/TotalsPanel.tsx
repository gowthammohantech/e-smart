import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Animated, Pressable, View } from 'react-native';
import { Collapse } from './Collapse';
import { Icon } from './Icon';
import { useTheme } from '../theme/ThemeProvider';
import { useIsDesktop } from '../theme/breakpoints';
import { Text } from './Text';
import { DocumentTotals } from '@esmart/core/types';
import { formatMoney } from '@esmart/core/lib/format';
import { flattenTaxComponents } from '@esmart/core/domain/lineCalc';
import { Money, add, isZero, money, subtract } from '@esmart/core/lib/money';

/** The totals' widest on a desktop: labels and amounts stay close enough to read across. */
export const TOTALS_MAX_WIDTH = 420;

function Row({
  label,
  value,
  bold,
  tone,
  onPress,
}: {
  label: string;
  value: string;
  bold?: boolean;
  tone?: 'muted' | 'default' | 'good' | 'bad';
  /** The row opens its own editor: shown with a pencil beside the label. */
  onPress?: () => void;
}) {
  const t = useTheme();
  const body = (
    <>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, flexShrink: 1 }}>
        <Text variant={bold ? 'body' : 'small'} tone={tone ?? (bold ? 'default' : 'muted')} weight={bold ? '700' : '400'}>
          {label}
        </Text>
        {onPress ? <Icon name="pencil-outline" size={13} color={t.c.muted} /> : null}
      </View>
      <Text
        variant={bold ? 'title' : 'small'}
        weight={bold ? '700' : '500'}
        tone={tone ?? 'default'}
        style={{ fontVariant: ['tabular-nums'] }}
      >
        {value}
      </Text>
    </>
  );
  return onPress ? (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${label} ${value}`}
      style={({ pressed }) => ({ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 12, opacity: pressed ? 0.6 : 1 })}
    >
      {body}
    </Pressable>
  ) : (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>{body}</View>
  );
}

/** A fold's chevron, turning from down to up as it opens. */
function Chevron({ progress }: { progress: Animated.Value }) {
  const t = useTheme();
  return (
    <Animated.View style={{ transform: [{ rotate: progress.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '180deg'] }) }] }}>
      <Icon name="chevron-down" size={14} color={t.c.muted} />
    </Animated.View>
  );
}

/**
 * The tax and total breakdown the PRD requires on every document: every
 * component is itemised so the customer can see exactly how the total was
 * reached.
 */
export function TotalsPanel({
  totals,
  currency,
  baseCurrency,
  exchangeRate,
  compact,
  tds,
  itc,
  cess,
  chargesLabel,
  adjust,
  onEditDiscount,
  discountLabel,
  onEditCharges,
  roundOff,
}: {
  totals: DocumentTotals;
  /** The charges row's name (freight, packing…); other charges when unset. */
  chargesLabel?: string;
  /**
   * TDS kept back on a supplier's bill, with how it reads ("TDS 194C @ 2%"); or, on an invoice, what
   * the customer is expected to deduct, with `netLabel` for what they then pay (the total is unchanged).
   */
  tds?: { label: string; amount: Money; netLabel?: string };
  /** On a purchase: the input tax credit by bucket (eligible, capital goods, reverse charge, blocked, ineligible). */
  itc?: { title: string; rows: { label: string; amount: Money; tone?: 'muted' | 'bad' }[] };
  /** The cess item by item ("Cess 12% on ₹1,000.00" under each item's name); adds up to the cess lines above. */
  cess?: { title: string; rows: { key: string; label: string; detail: string; amount: Money }[] };
  currency: string;
  baseCurrency?: string;
  exchangeRate?: number;
  compact?: boolean;
  /** Controls that change the total (discount, charges, round off), shown just above it. */
  adjust?: React.ReactNode;
  /** The discount on the total opens its editor when pressed; `discountLabel` names it ("Discount 10%"). */
  onEditDiscount?: () => void;
  discountLabel?: string;
  /** The charges open their editor when pressed. */
  onEditCharges?: () => void;
  /** The round off row as the screen draws it (with its switch), in place of the plain one; shown even at nothing. */
  roundOff?: React.ReactNode;
}) {
  const t = useTheme();
  const { t: tr } = useTranslation(['common']);
  const components = flattenTaxComponents(totals.taxLines, currency);
  const showFx = !!baseCurrency && baseCurrency !== currency;
  const desktop = useIsDesktop();
  const [cessOpen, setCessOpen] = useState(false);
  const [taxOpen, setTaxOpen] = useState(false);
  // Drive the slide and the chevron's turn together; in state, read while rendering.
  const [taxProgress] = useState(() => new Animated.Value(0));
  const [cessProgress] = useState(() => new Animated.Value(0));
  // Plain CGST and SGST (or one IGST) stay as they are; anything more folds to one line.
  const foldTax = components.length > 2;
  const taxSum = components.reduce((sum, c) => add(sum, c.amount), money(0, currency));
  const taxTitle = tr(components.some((c) => c.type === 'CESS') ? 'common:totals.taxAndCess' : 'common:totals.taxes');
  const cessTotal = (cess?.rows ?? []).reduce((sum, r) => add(sum, r.amount), money(0, currency));

  return (
    // On a desktop a wide card keeps the totals at its right edge, as on a printed invoice.
    <View style={[{ gap: compact ? 6 : 8 }, desktop ? { width: '100%', maxWidth: TOTALS_MAX_WIDTH, alignSelf: 'flex-end' } : null]}>
      <Row label={tr('common:totals.subtotal')} value={formatMoney(totals.subtotal)} />

      {!isZero(totals.lineDiscount) ? (
        <Row label={tr('common:totals.lineDiscounts')} value={`− ${formatMoney(totals.lineDiscount)}`} tone="good" />
      ) : null}

      {totals.chargesTaxed && !isZero(totals.chargesTaxed) ? (
        // Taxed charges (inside the taxable value) open the same editor as untaxed ones: once set, their "+ Add"
        // link is gone, so this row is the only way back to change or remove them.
        // Named as picked in the charges editor (Handling, Packing…).
        <Row label={chargesLabel ?? tr('common:totals.chargesTaxed')} value={formatMoney(totals.chargesTaxed)} onPress={onEditCharges} />
      ) : null}

      <Row label={tr('common:totals.taxableValue')} value={formatMoney(totals.taxableAmount)} />

      {foldTax ? (
        // More than CGST and SGST (cess, or several rates): one line with the tax in all, opened for each rate.
        <>
          <Pressable
            onPress={() => setTaxOpen((o) => !o)}
            accessibilityRole="button"
            accessibilityState={{ expanded: taxOpen }}
            accessibilityLabel={`${taxTitle} ${formatMoney(taxSum)}`}
            style={({ pressed }) => ({ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 12, opacity: pressed ? 0.6 : 1 })}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 1 }}>
              <Text variant="small" tone="muted">
                {taxTitle}
              </Text>
              <Chevron progress={taxProgress} />
            </View>
            <Text variant="small" weight="500" style={{ fontVariant: ['tabular-nums'] }}>
              {formatMoney(taxSum)}
            </Text>
          </Pressable>
          {/* Slides open and shut as Notes & Terms does. */}
          <Collapse open={taxOpen} progress={taxProgress} style={{ gap: compact ? 6 : 8, paddingLeft: 12, borderLeftWidth: 2, borderLeftColor: t.c.line }}>
            {components.map((c) => (
              <Row key={c.label} label={c.label} value={formatMoney(c.amount)} />
            ))}
          </Collapse>
        </>
      ) : (
        components.map((c) => <Row key={c.label} label={c.label} value={formatMoney(c.amount)} />)
      )}

      {!isZero(totals.documentDiscount) ? (
        <Row label={discountLabel ?? tr('common:totals.discountOnTotal')} value={`− ${formatMoney(totals.documentDiscount)}`} tone="good" onPress={onEditDiscount} />
      ) : null}

      {totals.reimbursements && !isZero(totals.reimbursements) ? (
        <Row label={tr('common:totals.reimbursements')} value={formatMoney(totals.reimbursements)} />
      ) : null}

      {!isZero(totals.charges) ? <Row label={chargesLabel ?? tr('common:totals.otherCharges')} value={formatMoney(totals.charges)} onPress={onEditCharges} /> : null}

      {/* TCS is inside the grand total (lineCalc): without its row the rows wouldn't add up to Total. */}
      {totals.tcs && !isZero(totals.tcs) ? <Row label={tr('common:totals.tcs')} value={formatMoney(totals.tcs)} /> : null}

      {roundOff ?? (!isZero(totals.roundOff) ? (
        <Row label={tr('common:totals.roundOff')} value={formatMoney(totals.roundOff, { signed: true })} />
      ) : null)}

      {adjust}

      <View style={{ height: 1, backgroundColor: t.c.line, marginVertical: 4 }} />

      <Row label={tr('common:totals.total')} value={formatMoney(totals.grandTotal)} bold />

      {tds && !isZero(tds.amount) ? (
        <>
          <Row label={tds.label} value={`− ${formatMoney(tds.amount)}`} />
          <Row label={tds.netLabel ?? tr('common:totals.payableToSupplier')} value={formatMoney(subtract(totals.grandTotal, tds.amount))} bold />
        </>
      ) : null}

      {itc && itc.rows.length ? (
        <View style={{ gap: 4, marginTop: 4 }}>
          <Text variant="micro" tone="muted" weight="600">
            {itc.title}
          </Text>
          {itc.rows.map((r) => (
            <Row key={r.label} label={r.label} value={formatMoney(r.amount)} tone={r.tone} />
          ))}
        </View>
      ) : null}

      {cess && cess.rows.length ? (
        <View style={{ gap: 6, marginTop: 4 }}>
          {/* Folded by default: one line with the cess in all, opened for the item-by-item rows. */}
          <Pressable
            onPress={() => setCessOpen((o) => !o)}
            accessibilityRole="button"
            accessibilityState={{ expanded: cessOpen }}
            accessibilityLabel={`${cess.title} ${formatMoney(cessTotal)}`}
            style={({ pressed }) => ({ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 12, opacity: pressed ? 0.6 : 1 })}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 1 }}>
              <Text variant="micro" tone="muted" weight="600">
                {cess.title}
              </Text>
              <Chevron progress={cessProgress} />
            </View>
            {cessOpen ? null : (
              <Text variant="small" weight="500" style={{ fontVariant: ['tabular-nums'] }}>
                {formatMoney(cessTotal)}
              </Text>
            )}
          </Pressable>
          <Collapse open={cessOpen} progress={cessProgress} style={{ gap: 6 }}>
          {cess.rows.map((r) => (
            <View key={r.key} style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
              <View style={{ flexShrink: 1 }}>
                <Text variant="small" numberOfLines={1}>
                  {r.label}
                </Text>
                <Text variant="micro" tone="muted">
                  {r.detail}
                </Text>
              </View>
              <Text variant="small" weight="500" style={{ fontVariant: ['tabular-nums'] }}>
                {formatMoney(r.amount)}
              </Text>
            </View>
          ))}
          </Collapse>
        </View>
      ) : null}

      {totals.reverseChargeTax && !isZero(totals.reverseChargeTax) ? (
        <Row label={tr('common:totals.reverseChargeTax')} value={formatMoney(totals.reverseChargeTax)} />
      ) : null}

      {showFx ? (
        <Text variant="micro" tone="muted" style={{ textAlign: 'right' }}>
          {tr('common:totals.fxNote', {
            amount: formatMoney(totals.grandTotalBase),
            currency,
            rate: exchangeRate?.toFixed(4),
            baseCurrency,
          })}
        </Text>
      ) : null}
    </View>
  );
}
