import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { Button } from '@esmart/ui/components/Button';
import { Checkbox } from '@esmart/ui/components/Checkbox';
import { Icon } from '@esmart/ui/components/Icon';
import { Sheet } from '@esmart/ui/components/Sheet';
import { Text } from '@esmart/ui/components/Text';
import { useToast } from '@esmart/ui/components/Toast';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { answerFilings, type FilingAnswerItem } from '../../remote/queries';
import { useActiveCompany } from '../../store/selectors';
import { filingPeriodLabel } from './labels';

type Due = { kind: string; period: string; gstin?: string; status: string };

/** A period asked about: every return due for it (GSTR-1 and GSTR-3B, each GSTIN's), under one name. */
type Group = { label: string; items: FilingAnswerItem[] };

/** The returns the calendar asks about (`ask`), by the period they are for, oldest first. */
export function askedGroups<T extends Due>(calendar: T[], qrmp: boolean): Group[] {
  const groups = new Map<string, Group>();
  const asked = calendar
    .filter((d): d is T & { gstin: string } => d.status === 'ask' && !!d.gstin)
    // MMYYYY, oldest first: by the year, then the month.
    .sort((a, b) => (a.period.slice(2) + a.period.slice(0, 2)).localeCompare(b.period.slice(2) + b.period.slice(0, 2)));
  for (const d of asked) {
    const label = filingPeriodLabel(d, qrmp);
    const g = groups.get(label) ?? { label, items: [] };
    g.items.push(d as unknown as FilingAnswerItem);
    groups.set(label, g);
  }
  return [...groups.values()];
}

/**
 * Asks about returns due before the business joined, which the app can't know were filed: "November
 * 2026: already filed?" for one period, "Were these months filed?" for several (old invoices added,
 * say), all at once or month by month. "Filed" only takes them off the reminder; it closes nothing in
 * the books, so old invoices can still be added. Nothing shows when there's nothing to ask, or for a
 * user who can't answer for the business.
 *
 * `compact`: the sidebar's narrow card.
 */
export function FilingQuestion({ calendar, canAnswer, compact }: { calendar: Due[]; canAnswer: boolean; compact?: boolean }) {
  const t = useTheme();
  const { t: tr } = useTranslation(['reports']);
  const toast = useToast();
  const qrmp = useActiveCompany()?.taxRegistration?.returnFrequency === 'qrmp';
  const groups = askedGroups(calendar, qrmp);
  const [busy, setBusy] = useState<'filed' | 'notFiled' | null>(null);
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  if (!canAnswer || groups.length === 0) return null;

  const send = async (filed: FilingAnswerItem[], notFiled: FilingAnswerItem[], which: 'filed' | 'notFiled') => {
    setBusy(which);
    try {
      await answerFilings(filed, 'filed');
      await answerFilings(notFiled, 'notFiled');
      setPicking(false);
    } catch {
      toast.show(tr('reports:dash.filings.question.failed'), 'error');
    } finally {
      setBusy(null);
    }
  };
  const all = groups.flatMap((g) => g.items);
  const one = groups.length === 1;
  const size = 'sm';

  return (
    <View style={{ gap: compact ? t.spacing.xs : t.spacing.sm }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.xs }}>
        <Icon name="help-circle-outline" size={16} color={t.c.primary} />
        <Text variant={compact ? 'small' : 'body'} weight="600" style={{ flex: 1 }} numberOfLines={compact ? 2 : undefined}>
          {one ? tr('reports:dash.filings.question.one', { period: groups[0].label }) : tr('reports:dash.filings.question.many')}
        </Text>
      </View>
      <Text variant="caption" tone="muted" numberOfLines={compact ? 3 : undefined}>
        {one
          ? tr('reports:dash.filings.question.oneHint')
          : tr('reports:dash.filings.question.manyHint', { count: groups.length, from: groups[0].label, to: groups[groups.length - 1].label })}
      </Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: t.spacing.xs }}>
        <Button
          title={one ? tr('reports:dash.filings.question.yes') : tr('reports:dash.filings.question.allFiled')}
          size={size}
          loading={busy === 'filed'}
          disabled={!!busy}
          onPress={() => send(all, [], 'filed')}
        />
        {one ? (
          <Button title={tr('reports:dash.filings.question.notYet')} variant="secondary" size={size} loading={busy === 'notFiled'} disabled={!!busy} onPress={() => send([], all, 'notFiled')} />
        ) : (
          <Button
            title={tr('reports:dash.filings.question.pick')}
            variant="secondary"
            size={size}
            disabled={!!busy}
            onPress={() => {
              setPicked(new Set());
              setPicking(true);
            }}
          />
        )}
      </View>
      <Sheet
        visible={picking}
        onClose={() => setPicking(false)}
        title={tr('reports:dash.filings.question.pickTitle')}
        subtitle={tr('reports:dash.filings.question.pickHint')}
        desktopAs="dialog"
        desktopWidth={420}
        footer={
          <Button
            title={tr('reports:dash.filings.question.save')}
            fullWidth
            loading={!!busy}
            onPress={() =>
              send(
                groups.filter((g) => picked.has(g.label)).flatMap((g) => g.items),
                groups.filter((g) => !picked.has(g.label)).flatMap((g) => g.items),
                'filed',
              )
            }
          />
        }
      >
        {/* The sheet's body has no padding of its own: in line with its title. */}
        <View style={{ paddingHorizontal: t.spacing.lg }}>
          {groups.map((g) => {
            const on = picked.has(g.label);
            const toggle = () =>
              setPicked((s) => {
                const next = new Set(s);
                if (on) next.delete(g.label);
                else next.add(g.label);
                return next;
              });
            return (
              // The month's name toggles it too; the box is what a keyboard or screen reader reaches.
              <View key={g.label} style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.md, paddingVertical: t.spacing.sm }}>
                <Checkbox label={tr('reports:dash.filings.question.pickRow', { period: g.label })} checked={on} onChange={toggle} />
                <Text variant="body" style={{ flex: 1 }} onPress={toggle} aria-hidden>
                  {g.label}
                </Text>
                <Text variant="caption" tone={on ? 'good' : 'muted'} aria-hidden>
                  {on ? tr('reports:dash.filings.status.filed') : tr('reports:dash.filings.question.notYet')}
                </Text>
              </View>
            );
          })}
        </View>
      </Sheet>
    </View>
  );
}
