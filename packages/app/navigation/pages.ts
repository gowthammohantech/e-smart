import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { IconName } from '@esmart/ui/components/Icon';
import { canOpen, type Module } from '@esmart/core/domain/plan';
import type { PlanTier } from '@esmart/core/types';
import { useDisabledModules, useModuleSet, usePlan } from '../store/selectors';
import { MENU, SETTINGS, TOOLS, appHref, section, sectionPath, type SettingsGroupKey } from './menu';
import { BOOKS_LINKS, REPORTS, STOCK_ACTIONS } from './hubs';
import type { TabName } from './tabs';
import { useSectionLabel } from './sectionLabel';

export type SubLink = { href: string; labelKey: string };

/**
 * The pages under each section, from `MENU`. The desktop sidebar shows them
 * under the open section; search finds them by name on every platform.
 */
export const SECTION_LINKS: Partial<Record<TabName, SubLink[]>> = Object.fromEntries(
  MENU.filter((s) => s.pages.length > 0).map((s) => [s.name, s.pages.map((p) => ({ href: p.route, labelKey: p.labelKey }))]),
);

/**
 * Where a section leads on a plan: its own page, or the first of its pages the
 * plan can open when the section's page is locked (Stock on Free still has
 * Items & services). Null when the plan can open none of it.
 */
export function sectionHref(plan: PlanTier, name: TabName, disabled?: readonly Module[] | null): string | null {
  if (canOpen(plan, sectionPath(name), disabled)) return sectionPath(name);
  return section(name).pages.find((p) => !p.action && canOpen(plan, p.route, disabled))?.route ?? null;
}

/** Where the desktop's Settings entry opens: the first settings page. */
export const SETTINGS_HREF = SETTINGS[0].pages[0].route;

/** The groups that make up Settings (the desktop's settings navigation). */
export const SETTINGS_GROUPS: readonly SettingsGroupKey[] = SETTINGS.map((g) => g.key);

export type AppPage = {
  key: string;
  title: string;
  /** Where it sits, e.g. "Sell" or "Settings · Account". */
  subtitle?: string;
  icon: IconName;
  route: string;
};

/**
 * Every page a person can navigate to — the sections, the pages under them,
 * the tools and the settings — minus what the plan can't open. One entry per
 * page, in menu order.
 */
export function useAppPages(): AppPage[] {
  const { t: tr } = useTranslation(['nav', 'books', 'reports', 'inventory']);
  const sectionLabel = useSectionLabel();
  const plan = usePlan();
  const disabled = useDisabledModules();
  const full = useModuleSet() === 'full';

  return useMemo(() => {
    const list: AppPage[] = [];
    // A page a hub lists that the menu has too (Cost Centres) is found once.
    const add = (page: AppPage) => canOpen(plan, page.route, disabled) && !list.some((p) => p.route === appHref(page.route)) && list.push({ ...page, route: appHref(page.route) });

    MENU.filter((s) => s.name !== 'more').forEach((s) => {
      const name = sectionLabel(s.name);
      const href = sectionHref(plan, s.name, disabled);
      if (href) add({ key: `tab-${s.name}`, title: name, icon: s.icon, route: href });
      s.pages.forEach((p) =>
        add({
          key: p.route,
          title: tr(p.labelKey as 'nav:title.invoices'),
          // "Sell · Adjustments": the section and, where it has one, the category inside it.
          subtitle: p.group ? `${name} · ${tr(`nav:menuGroup.${p.group}`)}` : name,
          icon: p.icon,
          route: p.route,
        }),
      );
    });

    // The pages inside the hubs, under the hub they sit in: "Trial Balance · Books", "Sales Summary · Reports".
    const books = tr('books:hub.title');
    BOOKS_LINKS.forEach((l) => add({ key: l.route, title: tr(`books:hub.${l.key}`), subtitle: books, icon: l.icon, route: l.route }));
    const reports = sectionLabel('reports');
    // As the hub shows them: the TDS and TCS reports only in the full version.
    REPORTS.filter((r) => full || !r.tax).forEach((r) =>
      add({ key: `/reports/${r.key}`, title: tr(`reports:report.${r.id}.title`), subtitle: reports, icon: r.icon, route: `/reports/${r.key}` }),
    );
    const stock = sectionLabel('inventory');
    STOCK_ACTIONS.forEach((a) => add({ key: a.route, title: tr(a.labelKey), subtitle: stock, icon: a.icon, route: a.route }));

    const tools = tr('nav:more.group.tools');
    TOOLS.forEach((p) => add({ key: p.route, title: tr(p.labelKey as 'nav:title.invoices'), subtitle: tools, icon: p.icon, route: p.route }));

    // "Settings · Account", so searching "settings" finds them too.
    const settings = tr('nav:shell.settings');
    SETTINGS.forEach((g) => {
      const subtitle = `${settings} · ${tr(g.labelKey as 'nav:more.group.account')}`;
      g.pages.forEach((p) => add({ key: p.route, title: tr(p.labelKey as 'nav:title.invoices'), subtitle, icon: p.icon, route: p.route }));
    });

    return list;
  }, [tr, sectionLabel, plan, disabled, full]);
}

/** Pages whose name matches, then pages in a matching section ("sales" finds the Sales pages). */
export function matchPages(pages: AppPage[], query: string, limit = 8): AppPage[] {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];
  const byTitle = pages.filter((p) => p.title.toLowerCase().includes(q));
  const bySection = pages.filter((p) => !byTitle.includes(p) && p.subtitle?.toLowerCase().includes(q));
  return [...byTitle, ...bySection].slice(0, limit);
}
