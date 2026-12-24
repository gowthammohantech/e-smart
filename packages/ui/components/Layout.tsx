import React, { useEffect, useRef, useState } from 'react';
import { Platform, StyleProp, View, ViewStyle } from 'react-native';
import { useTheme } from '../theme/ThemeProvider';
import { FORM_MAX_WIDTH, WIDE_FORM_MAX_WIDTH, useIsDesktop, useIsXL } from '../theme/breakpoints';
import { Card } from './Card';
import { Text } from './Text';

/**
 * Two columns side by side on a desktop browser; on a phone the left column
 * simply comes first, so screens keep their mobile reading order. `ratio`
 * shares the width unevenly, e.g. [3, 2] for charts beside a list.
 */
export function Columns({ left, right, ratio = [1, 1] }: { left: React.ReactNode; right: React.ReactNode; ratio?: [number, number] }) {
  const t = useTheme();
  const desktop = useIsDesktop();
  if (!desktop) {
    return (
      <>
        {left}
        {right}
      </>
    );
  }
  return (
    <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: t.spacing.xl }}>
      <View style={{ flex: ratio[0], minWidth: 0 }}>{left}</View>
      <View style={{ flex: ratio[1], minWidth: 0 }}>{right}</View>
    </View>
  );
}

/**
 * Boxes two to a row on a desktop, three on a big monitor or a TV, the boxes in a row always the
 * same height: each box is a section header and one card, and the card takes usePairFill's style
 * to grow to the row's height. A short last row shares the width between what is in it. On a
 * phone they stack in the order given.
 */
export function PairedRows({ blocks }: { blocks: { key: string; node: React.ReactNode }[] }) {
  const t = useTheme();
  const desktop = useIsDesktop();
  const per = useIsXL() ? 3 : 2;
  const shown = blocks.filter((b) => b.node);
  if (!desktop) return <>{shown.map((b) => <React.Fragment key={b.key}>{b.node}</React.Fragment>)}</>;
  const rows: (typeof shown)[] = [];
  for (let i = 0; i < shown.length; i += per) rows.push(shown.slice(i, i + per));
  return (
    <>
      {rows.map((row) => (
        <View key={row.map((b) => b.key).join('|')} style={{ flexDirection: 'row', alignItems: 'stretch', gap: t.spacing.xl }}>
          {row.map((b) => (
            <View key={b.key} style={{ flex: 1, minWidth: 0 }}>
              {b.node}
            </View>
          ))}
        </View>
      ))}
    </>
  );
}

/** The style a PairedRows box's card takes to grow to its row's height (nothing on a phone). */
export function usePairFill(): ViewStyle | undefined {
  return useIsDesktop() ? { flexGrow: 1 } : undefined;
}

/**
 * Stacks its children (usually StatRows) on a phone and lays them out in one
 * line on a desktop, so four stat tiles sit across instead of in pairs.
 */
export function StatGrid({ children }: { children: React.ReactNode }) {
  const t = useTheme();
  const desktop = useIsDesktop();
  return (
    <View style={{ flexDirection: desktop ? 'row' : 'column', gap: t.spacing.md }}>
      {/* The tiles share the page's width, so a row of them ends where the sections below it do. */}
      {React.Children.map(children, (child) => (child && desktop ? <View style={{ flex: 1 }}>{child}</View> : child))}
    </View>
  );
}

/**
 * Keeps a form at a readable width on a desktop instead of stretching across
 * the content column, lined up under the page title at the left. A no-op on phones.
 */
export function FormContainer({
  children,
  wide = false,
  style,
}: {
  children: React.ReactNode;
  /** Long multi-section forms get a little more room. */
  wide?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const desktop = useIsDesktop();
  if (!desktop) return <View style={[{ flex: 1 }, style]}>{children}</View>;
  return (
    <View style={[{ flex: 1, width: '100%', maxWidth: wide ? WIDE_FORM_MAX_WIDTH : FORM_MAX_WIDTH, alignSelf: 'flex-start' }, style]}>
      {children}
    </View>
  );
}

/**
 * Form fields side by side on a desktop, stacked on a phone. On a phone it
 * adds no wrapper, so the fields keep the parent column's spacing.
 *
 * On a desktop the row is shared between the fields shown, and a lone field keeps half of it
 * rather than stretching across. So rows of halves line up down a form whichever fields a
 * document shows. `columns` fixes the count instead (e.g. a single field meant for a third).
 */
export function FieldRow({ children, columns }: { children: React.ReactNode; columns?: number }) {
  const t = useTheme();
  const desktop = useIsDesktop();
  if (!desktop) return <>{children}</>;
  const shown = React.Children.toArray(children).filter(Boolean);
  const slots = Math.max(columns ?? (shown.length === 1 ? 2 : 0), shown.length);
  return (
    <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: t.spacing.lg }}>
      {shown.map((child, i) => (
        <View key={i} style={{ flex: 1, minWidth: 0 }}>
          {child}
        </View>
      ))}
      {Array.from({ length: Math.max(0, slots - shown.length) }, (_, i) => (
        <View key={`gap-${i}`} style={{ flex: 1 }} />
      ))}
    </View>
  );
}

/** Wide enough for three fields to a row; narrower keeps two. */
const FIELD_GRID_THREE_MIN = 1000;

/**
 * Fields across rows on a desktop: two to a row, or three when the grid is wide enough (1000px
 * and more), or `columns` to fix it. A last row that isn't full shares its width between what is
 * in it, so no field has an empty slot beside it; `fillLastRow={false}` keeps it in the columns
 * above, for a grid of like cards. Pass fields that may not show as null: only
 * those shown are laid out. A phone stacks them, with no wrapper, in the parent column's spacing.
 */
export function FieldGrid({ items, columns, fillLastRow = true }: { items: React.ReactNode[]; columns?: 2 | 3; fillLastRow?: boolean }) {
  const t = useTheme();
  const desktop = useIsDesktop();
  const [width, setWidth] = React.useState(0);
  const shown = items.filter(Boolean);
  if (!desktop) return <>{shown}</>;
  const per = columns ?? (width >= FIELD_GRID_THREE_MIN ? 3 : 2);
  const rows: React.ReactNode[][] = [];
  for (let i = 0; i < shown.length; i += per) rows.push(shown.slice(i, i + per));
  return (
    <View style={{ gap: t.spacing.lg }} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
      {rows.map((row, r) => (
        <View key={r} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: t.spacing.lg }}>
          {row.map((node, c) => (
            <View key={c} style={{ flex: 1, minWidth: 0 }}>
              {node}
            </View>
          ))}
          {/* Kept in the columns above instead: the short last row leaves its empty slots empty. */}
          {fillLastRow ? null : Array.from({ length: per - row.length }, (_, c) => <View key={`gap${c}`} style={{ flex: 1, minWidth: 0 }} />)}
        </View>
      ))}
    </View>
  );
}

/**
 * A titled card grouping related fields, for desktop form layouts. `action`
 * sits at the right of the title (e.g. a pair of text links).
 */
export function FormSection({ title, action, children }: { title: string; action?: React.ReactNode; children: React.ReactNode }) {
  const t = useTheme();
  return (
    <Card style={{ gap: t.spacing.lg }}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: t.spacing.md }}>
        <Text variant="caption" tone="muted" weight="700" style={{ textTransform: 'uppercase', letterSpacing: 0.8 }}>
          {title}
        </Text>
        {action}
      </View>
      {children}
    </Card>
  );
}

/**
 * A main area with a side column beside it on a desktop (summaries, status,
 * actions); stacked, main first, on a phone.
 */
export function SplitPane({
  main,
  side,
  sideWidth = 340,
  style,
  stickySide,
}: {
  main: React.ReactNode;
  /** Nothing here gives the main area the full width. */
  side?: React.ReactNode;
  sideWidth?: number;
  style?: StyleProp<ViewStyle>;
  /** Web: the side column stays in view while the main one scrolls (a summary beside a long form). */
  stickySide?: boolean;
}) {
  const t = useTheme();
  const desktop = useIsDesktop();
  const sticky = !!stickySide && Platform.OS === 'web' && desktop && !!side;
  const sideRef = useRef<View>(null);
  const [sideHeight, setSideHeight] = useState(0);
  const [viewHeight, setViewHeight] = useState(0);
  // The height of what scrolls the page: the nearest scrolling box above the side column, kept as it resizes.
  useEffect(() => {
    if (!sticky || typeof window === 'undefined') return;
    let box = (sideRef.current as unknown as HTMLElement | null)?.parentElement ?? null;
    while (box && !/(auto|scroll)/.test(window.getComputedStyle(box).overflowY)) box = box.parentElement;
    const measure = () => setViewHeight(box ? box.clientHeight : window.innerHeight);
    measure();
    const observer = typeof ResizeObserver !== 'undefined' && box ? new ResizeObserver(measure) : null;
    if (observer && box) observer.observe(box);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [sticky]);
  if (!desktop) {
    return (
      <View style={[{ gap: t.spacing.lg }, style]}>
        {main}
        {side}
      </View>
    );
  }
  // A side column taller than the view sticks by its foot, not its head (a negative top): it scrolls up with the
  // page until its last row is in view, then stays. Pinned by its head it hid whatever ran past the bottom.
  const top = viewHeight && sideHeight ? Math.min(t.spacing.lg, viewHeight - sideHeight - t.spacing.lg) : t.spacing.lg;
  return (
    <View style={[{ flex: 1, flexDirection: 'row', alignItems: 'flex-start', gap: t.spacing.xl }, style]}>
      <View style={{ flex: 1, minWidth: 0, alignSelf: 'stretch' }}>{main}</View>
      {side ? (
        <View
          ref={sideRef}
          onLayout={sticky ? (e) => setSideHeight(Math.round(e.nativeEvent.layout.height)) : undefined}
          style={[
            { width: sideWidth, gap: t.spacing.lg },
            // RN's types don't list 'sticky'; react-native-web passes it through to CSS.
            sticky ? ({ position: 'sticky', top } as unknown as ViewStyle) : null,
          ]}
        >
          {side}
        </View>
      ) : null}
    </View>
  );
}
