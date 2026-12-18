import React from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Icon } from '@esmart/ui/components/Icon';
import { Text } from '@esmart/ui/components/Text';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { focusRing, type WebPressState } from '@esmart/ui/theme/interaction';
import { businessDate, daysBetween, formatDate } from '@esmart/core/lib/date';
import { appHref } from '@esmart/app/navigation/menu';
import { useFilingsHub } from '@esmart/app/remote/queries';
import { useActiveCompany, useCanOpen, useDashboardScope } from '@esmart/app/store/selectors';
import { filingPeriodLabel } from '@esmart/app/features/dashboard/labels';
import { FilingQuestion, askedGroups } from '@esmart/app/features/dashboard/FilingQuestion';
import { leaveGuarded } from '@esmart/app/components/useLeaveGuard';

const RETURNS = '/gst/returns';
const GSTR1 = '/gst/gstr1';

/** The GSTR-1 page for one month (MMYYYY): its first to its last day. */
function gstr1Href(period: string): string {
  const yy = Number(period.slice(2));
  const mm = Number(period.slice(0, 2));
  const last = new Date(Date.UTC(yy, mm, 0)).toISOString().slice(0, 10);
  return `${GSTR1}?range=custom&from=${period.slice(2)}-${period.slice(0, 2)}-01&to=${last}`;
}

/**
 * The next return or deposit due, at the foot of the open sidebar: what it is, for which
 * period, and how long is left (or how late it is). It reads the same filing calendar as Home's
 * card (one request between them), on every plan. It links to GST returns, or to GSTR-1 on a plan
 * without them (Free). Nothing shows until it has loaded, on a failure, or with GST switched off;
 * with nothing left to file it says so.
 */
export function SidebarDueCard() {
  const t = useTheme();
  const { t: tr } = useTranslation(['nav', 'reports']);
  const router = useRouter();
  const canOpen = useCanOpen();
  const target = canOpen(RETURNS) ? RETURNS : canOpen(GSTR1) ? GSTR1 : null;
  const { branchId } = useDashboardScope();
  const q = useFilingsHub(branchId, !!target);
  const qrmp = useActiveCompany()?.taxRegistration?.returnFrequency === 'qrmp';
  if (!target || !q.data) return null;

  // Returns due before the business joined are asked about first: until answered, the app can't
  // tell whether they were filed, so they aren't counted as due or late.
  if (q.data.canAnswer && askedGroups(q.data.calendar, qrmp).length > 0) {
    return (
      <View
        style={{
          marginTop: t.spacing.sm,
          padding: t.spacing.md,
          borderRadius: t.radius.md,
          borderWidth: 1,
          borderColor: t.c.line,
          backgroundColor: t.c.card2,
          gap: t.spacing.xs,
        }}
      >
        <Text variant="micro" weight="600" tone="muted" style={{ textTransform: 'uppercase', letterSpacing: 0.6 }} numberOfLines={1}>
          {tr('nav:shell.dueCard.heading')}
        </Text>
        <FilingQuestion calendar={q.data.calendar} canAnswer compact />
      </View>
    );
  }

  const today = businessDate();
  // Overdue first, then the nearest date. One asked about and not yet answered is neither.
  const open = q.data.calendar
    .filter((d) => d.status === 'pending' || d.status === 'overdue')
    .sort((a, b) => (a.status === 'overdue' ? 0 : 1) - (b.status === 'overdue' ? 0 : 1) || a.due.localeCompare(b.due));
  const next = open[0];
  const more = open.length - 1;

  const days = next ? daysBetween(today, next.due) : 0;
  const late = !!next && days < 0;
  const soon = !!next && !late && days <= 3;
  const accent = late ? t.c.bad : soon ? t.c.warn : t.c.primary;
  const when = !next
    ? ''
    : late
      ? tr('nav:shell.dueCard.overdue', { count: -days })
      : days === 0
        ? tr('nav:shell.dueCard.today')
        : days === 1
          ? tr('nav:shell.dueCard.tomorrow')
          : tr('nav:shell.dueCard.inDays', { count: days });
  const period = next ? filingPeriodLabel(next, qrmp) : '';
  const title = next ? tr(`reports:dash.filings.kind.${next.kind}` as 'reports:dash.filings.kind.gstr1') : tr('nav:shell.dueCard.allFiled');
  const label = next ? tr('nav:shell.dueCard.a11y', { title, period, when }) : title;
  // GSTR-1 opens on the card's month (MMYYYY), as a custom range the page reads from its address.
  const href = target === GSTR1 && next && (next.kind === 'gstr1' || next.kind === 'iff') ? gstr1Href(next.period) : target;

  return (
    <Pressable
      {...({ href } as object)}
      onPress={(e) => {
        e.preventDefault();
        leaveGuarded(() => router.navigate(appHref(href) as never));
      }}
      accessibilityRole="link"
      accessibilityLabel={label}
      style={(state) => {
        const { pressed, hovered, focused } = state as WebPressState;
        return {
          // Clear of the last menu row; nothing is left behind while it loads or has nothing to show.
          marginTop: t.spacing.sm,
          gap: t.spacing.xs,
          padding: t.spacing.md,
          borderRadius: t.radius.md,
          borderWidth: 1,
          borderColor: hovered ? t.c.lineStrong : t.c.line,
          backgroundColor: pressed || hovered ? t.c.mutedSoft : t.c.card2,
          ...focusRing(t, focused),
        };
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.xs }}>
        <Icon name={next ? 'calendar-clock' : 'check-circle-outline'} size={16} color={next ? accent : t.c.good} />
        <Text variant="micro" weight="600" tone="muted" style={{ flex: 1, textTransform: 'uppercase', letterSpacing: 0.6 }} numberOfLines={1}>
          {tr('nav:shell.dueCard.heading')}
        </Text>
      </View>
      <Text variant="small" weight="600" numberOfLines={1}>
        {title}
        {next ? <Text variant="small" tone="muted">{`  ${period}`}</Text> : null}
      </Text>
      {next ? (
        <Text variant="caption" weight={late || soon ? '600' : '500'} style={{ color: late || soon ? accent : t.c.muted }} numberOfLines={1}>
          {[tr('reports:dash.filings.due', { date: formatDate(next.due, 'd MMM') }), when].join(' · ')}
        </Text>
      ) : null}
      {next?.onPortal ? (
        // Filed on the GST website, not here (GSTR-3B on Free, a composition dealer's returns).
        <Text variant="caption" tone="muted" numberOfLines={1}>
          {tr('reports:dash.filings.onPortal')}
        </Text>
      ) : null}
      {next ? null : (
        <Text variant="caption" tone="muted" numberOfLines={2}>
          {tr('nav:shell.dueCard.allFiledHint')}
        </Text>
      )}
      {more > 0 ? (
        <Text variant="caption" tone="primary" weight="600" numberOfLines={1}>
          {tr('nav:shell.dueCard.more', { count: more })}
        </Text>
      ) : null}
    </Pressable>
  );
}
