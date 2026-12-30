import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Platform, Pressable, View, TextInput, type NativeSyntheticEvent, type TextInputKeyPressEventData } from 'react-native';
import { Icon, type IconName } from '../Icon';
import { useTheme } from '../../theme/ThemeProvider';
import { Sheet } from '../Sheet';
import { SearchBar } from '../SearchBar';
import { Text, TextTone } from '../Text';
import { EmptyState } from '../EmptyState';
import { Button, onMac } from '../Button';
import { useToast } from '../Toast';
import { useKeepScrollWhileOpen } from '../ScrollKeep';
import { useIsDesktop } from '../../theme/breakpoints';
import { SearchDropdown } from './SearchDropdown';
import { claimPickerOpener, clearPickerOpener, usePickerOpener } from './pickerOpener';
import type { WebPressState } from '../../theme/interaction';

export type SelectOption = {
  value: string;
  label: string;
  description?: string;
  icon?: IconName;
  /** Drawn where the icon goes, in its place: e.g. a business's logo. */
  leading?: React.ReactNode;
  trailing?: string;
  /** Other words the search matches, not shown: e.g. a unit's code ("SQF" finds Square Feet). */
  keywords?: string;
  disabled?: boolean;
  /** A coloured line under the description, e.g. an item's stock. */
  note?: { text: string; tone?: TextTone };
  /** Why this row can't be picked: shown dimmed, and tapping it shows this message instead. */
  blocked?: string;
  /** With `counted`: the most times it can be picked (an item's stock), and what tapping past it says. */
  max?: number;
  maxMessage?: string;
};

/** Hands the sheet's own toast (see Sheet `ownToasts`) out to the rows' press handlers. */
function ToastCapture({ intoRef }: { intoRef: React.MutableRefObject<ReturnType<typeof useToast> | null> }) {
  const toast = useToast();
  useEffect(() => {
    intoRef.current = toast;
  }, [intoRef, toast]);
  return null;
}

const WEB = Platform.OS === 'web';

/** The keys a picker answers to, as key caps with a word each: ↑ ↓ move · Enter select. */
function KeyHints({ hints }: { hints: { keys: string[]; label: string }[] }) {
  const t = useTheme();
  return (
    <View
      style={{ flexShrink: 1, maxWidth: '68%', flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', alignItems: 'center', columnGap: t.spacing.md, rowGap: 4 }}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {hints.map((h) => (
        <View key={h.label} style={{ flexDirection: 'row', alignItems: 'center', gap: 3 }}>
          {h.keys.map((k) => (
            <View
              key={k}
              style={{
                minWidth: 20,
                height: 20,
                paddingHorizontal: 5,
                borderRadius: t.radius.sm,
                borderWidth: 1,
                borderBottomWidth: 2,
                borderColor: t.c.line,
                backgroundColor: t.c.card2,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Text variant="caption" weight="600" tone="muted" style={{ fontSize: 11, lineHeight: 14 }}>
                {k}
              </Text>
            </View>
          ))}
          <Text variant="caption" tone="muted" style={{ marginLeft: 2 }}>
            {h.label}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** The width a counted row keeps clear at its right for its − count + × (see CountStepper). */
const STEPPER_ROOM = 148;

/**
 * A counted row's − count + ×: − at one un-picks it; + stops at the row's max (and says why when
 * tapped); × un-picks it whatever the count.
 */
function CountStepper({
  count,
  atMax,
  onLess,
  onMore,
  onClear,
  lessLabel,
  moreLabel,
  clearLabel,
}: {
  count: number;
  atMax: boolean;
  onLess: () => void;
  onMore: () => void;
  onClear: () => void;
  lessLabel: string;
  moreLabel: string;
  clearLabel: string;
}) {
  const t = useTheme();
  const step = (icon: IconName, label: string, onPress: () => void, dim: boolean, tone: 'primary' | 'muted' = 'primary') => (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={6}
      style={(state) => {
        const { hovered, pressed, focused } = state as WebPressState;
        return {
          width: 28,
          height: 28,
          borderRadius: t.radius.pill,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: pressed || hovered ? t.c.chip : t.c.paper,
          borderWidth: 1,
          borderColor: focused ? t.c.primary : t.c.line,
          opacity: dim ? 0.45 : 1,
        };
      }}
    >
      <Icon name={icon} size={16} color={tone === 'primary' ? t.c.primary : t.c.muted} />
    </Pressable>
  );
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
      {step('minus', lessLabel, onLess, false)}
      <Text variant="body" weight="700" tone="primary" style={{ minWidth: 28, textAlign: 'center', fontVariant: ['tabular-nums'] }} aria-live="polite">
        {count}
      </Text>
      {step('plus', moreLabel, onMore, atMax)}
      {step('close', clearLabel, onClear, false, 'muted')}
    </View>
  );
}

/** The most options a desktop shows as a dropdown under its field; more get the searchable drawer. */
const DROPDOWN_MAX_OPTIONS = 12;

/**
 * Every list can be searched, however short: the box is always there (`searchable` is kept so
 * callers still compile, but no longer turns it off).
 */
function showSearchFor(_count: number, _searchable: boolean, _creatable: boolean, _remote: boolean) {
  return true;
}

/**
 * Search-first selection, per the PRD UX principles. Used for every list the
 * user picks from — customers, items, accounts, categories, countries.
 */
export function SelectSheet({
  visible,
  onClose,
  title,
  subtitle,
  options,
  value,
  onSelect,
  searchable = true,
  searchPlaceholder,
  emptyMessage,
  footer,
  onCreate,
  createLabel,
  createPrompt,
  onQueryChange,
  loading,
  multiple = false,
  counted = false,
  onConfirm,
  confirmLabel,
  tabs,
  tab,
  onTabChange,
  onMore,
  loadingMore,
  tickStart = false,
}: {
  visible: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  options: SelectOption[];
  value?: string | null;
  onSelect?: (value: string) => void;
  searchable?: boolean;
  searchPlaceholder?: string;
  emptyMessage?: string;
  footer?: React.ReactNode;
  /** Offer the typed search text as a value of its own, for lists that aren't exhaustive. */
  onCreate?: (query: string) => void;
  createLabel?: (query: string) => string;
  /** With `onCreate`: a row shown before anything is typed ("Add your own charge name"), so a new value is found; it puts the cursor in the search. */
  createPrompt?: string;
  /**
   * The search is done elsewhere (on the server): the sheet reports what's typed and shows the
   * options it is given as they are, rather than filtering them itself.
   */
  onQueryChange?: (query: string) => void;
  /** While the options for what's typed are on their way. */
  loading?: boolean;
  /** Tick several rows, then confirm them together; `onSelect` is not called in this mode. */
  multiple?: boolean;
  /**
   * With `multiple`: no tick boxes. Each tap on a row picks it once more (up to its `max`), and the
   * count shows on the row with − and + beside it; − down to nothing un-picks it. `onConfirm` gets the counts.
   */
  counted?: boolean;
  onConfirm?: (values: string[], counts: Record<string, number>) => void;
  confirmLabel?: (count: number) => string;
  /** Tabs under the search box (All · Income · Customers): `tab` is the one picked, and `options` are its rows. */
  tabs?: { key: string; label: string }[];
  tab?: string;
  onTabChange?: (key: string) => void;
  /** A list searched on the server that has more rows than it sent: asked for as the list is scrolled to its end. */
  onMore?: () => void;
  loadingMore?: boolean;
  /**
   * One choice: the picked row is marked at its start with a green outlined tick, and every other row
   * with an empty circle, so the names line up; no tick at the end.
   */
  tickStart?: boolean;
}) {
  const t = useTheme();
  const desktop = useIsDesktop();
  const { t: tr } = useTranslation(['common']);
  const [query, setQuery] = useState('');
  // The form behind the sheet stays where it was when the sheet closes.
  useKeepScrollWhileOpen(visible);
  // Kept in tap order so whatever is confirmed arrives in the order it was picked.
  const [picked, setPicked] = useState<string[]>([]);
  // Counted picking: how many times each picked row was tapped.
  const [counts, setCounts] = useState<Record<string, number>>({});
  const countOf = (v: string) => (counted ? (counts[v] ?? 0) : picked.includes(v) ? 1 : 0);
  const confirmPicked = () => onConfirm?.(picked, Object.fromEntries(picked.map((v) => [v, countOf(v)])));
  const sheetToastRef = useRef<ReturnType<typeof useToast> | null>(null);
  const searchRef = useRef<TextInput | null>(null);

  const close = () => {
    setQuery('');
    onQueryChange?.('');
    setPicked([]);
    setCounts({});
    setStaleList(null);
    onClose();
  };

  // A desktop drops a short, plain list down under the field it was opened from rather than
  // opening a dialog: up to a dozen options, searched by typing in the field itself. Anything longer, typed into, ticked, with a footer or with rows to explain keeps
  // the sheet. Opened from somewhere other than a picker field, there is nothing to hang from.
  const opener = usePickerOpener();
  const dropdown =
    desktop &&
    visible &&
    !!opener &&
    options.length <= DROPDOWN_MAX_OPTIONS &&
    !onCreate &&
    !onQueryChange &&
    !multiple &&
    !footer &&
    !tabs?.length &&
    options.every((o) => !o.disabled && !o.blocked);
  useEffect(() => {
    if (dropdown) claimPickerOpener();
  }, [dropdown]);
  const closeDropdown = () => {
    const field = opener?.element;
    clearPickerOpener();
    close();
    // Back to the field, so the keyboard carries on from there.
    field?.focus?.();
  };

  const showSearch = showSearchFor(options.length, searchable, !!onCreate, !!onQueryChange);

  // The row the arrow keys (or the mouse) are on, by its value, not its place: a list searched on the
  // server arrives after the drawer opens, and reorders as it is typed into. Enter takes it. Null until
  // something moves it: then the row that is picked stands highlighted, else the first.
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, View>());
  const drawerOpen = visible && !dropdown;
  // Each opening starts again from what is picked.
  const [wasOpen, setWasOpen] = useState(drawerOpen);
  if (drawerOpen !== wasOpen) {
    setWasOpen(drawerOpen);
    if (drawerOpen) setActiveKey(null);
  }
  useEffect(() => {
    // On a desktop the cursor starts in the search, so typing and the arrow keys work at once. After
    // the drawer's own focus trap has put focus on its first button, not before. A phone keeps its
    // keyboard down until the search is tapped, so the list isn't hidden behind it.
    if (!drawerOpen || !desktop || !showSearch) return;
    const id = setTimeout(() => searchRef.current?.focus(), 60);
    return () => clearTimeout(id);
  }, [drawerOpen, desktop, showSearch]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q || onQueryChange) return options;
    // What starts with the search comes first, A to Z, then the rest that hold it, A to Z:
    // "k" lists Kavya and Kumar before Ankit and Mukesh.
    const starts = (o: SelectOption) => (o.label.toLowerCase().startsWith(q) ? 0 : 1);
    return options
      .filter((o) => [o.label, o.description, o.keywords].some((t) => (t ?? '').toLowerCase().includes(q)))
      .sort((a, b) => starts(a) - starts(b) || a.label.localeCompare(b.label));
  }, [options, query, onQueryChange]);

  const typed = query.trim();
  const canCreate = !!onCreate && !!typed && !filtered.some((o) => o.label.toLowerCase() === typed.toLowerCase());
  const createText = createLabel ? createLabel(typed) : tr('common:component.useTyped', { value: typed });

  // A list searched on the server still shows the last results while the new ones are on their way.
  // The highlight waits for them, rather than jumping to the top of rows about to be replaced: what
  // was listed when typing began is kept, and the results have come once the list is no longer that.
  const listed = filtered.map((o) => o.value).join('\u0000');
  const [staleList, setStaleList] = useState<string | null>(null);
  // Or a search has finished, whatever it brought back (the same rows, say).
  const [wasLoading, setWasLoading] = useState(!!loading);
  const searchDone = wasLoading && !loading;
  if (!!loading !== wasLoading) setWasLoading(!!loading);
  if (staleList !== null && !loading && (listed !== staleList || searchDone)) {
    setStaleList(null);
    setActiveKey(null);
  }

  // Nothing moved yet (or the row moved to has gone from the results): the picked row wherever it is
  // listed, searched for or not, so an edit opens on the customer it already has and finds it again
  // among the matches; when the list doesn't hold it, the first row.
  const keyed = activeKey ? filtered.findIndex((o) => o.value === activeKey) : -1;
  const pickedAt = value ? filtered.findIndex((o) => o.value === value) : -1;
  const current = keyed >= 0 ? keyed : pickedAt >= 0 ? pickedAt : 0;

  // The picked row in sight as the drawer opens, however far down the list it is; again once a list
  // searched on the server arrives with it. Not after the arrows or the mouse have moved on.
  const followed = activeKey === null ? filtered[current]?.value : undefined;
  useEffect(() => {
    if (!drawerOpen || !followed) return;
    const id = setTimeout(() => (rowRefs.current.get(followed) as unknown as { scrollIntoView?: (o: object) => void } | undefined)?.scrollIntoView?.({ block: 'nearest' }), 80);
    return () => clearTimeout(id);
  }, [drawerOpen, followed]);

  /** One more of a counted row, unless that would pass its `max`. */
  const add = (o: SelectOption) => {
    const n = counts[o.value] ?? 0;
    if (o.max !== undefined && n + 1 > o.max) {
      if (o.maxMessage) sheetToastRef.current?.show(o.maxMessage, 'error');
      return;
    }
    setCounts((c) => ({ ...c, [o.value]: n + 1 }));
    if (!n) setPicked((p) => [...p, o.value]);
  };
  /** One fewer; at none the row is no longer picked. `all`: none at once. */
  const remove = (o: SelectOption, all = false) => {
    const n = counts[o.value] ?? 0;
    if (all || n <= 1) {
      setCounts((c) => {
        const next = { ...c };
        delete next[o.value];
        return next;
      });
      setPicked((p) => p.filter((v) => v !== o.value));
    } else setCounts((c) => ({ ...c, [o.value]: n - 1 }));
  };

  /** A row clicked, or Enter on it: ticked when several are picked, otherwise chosen. */
  const pick = (o: SelectOption) => {
    if (o.disabled) return;
    if (o.blocked) {
      sheetToastRef.current?.show(o.blocked, 'error');
      return;
    }
    if (multiple && counted) {
      add(o);
      return;
    }
    if (multiple) {
      setPicked((p) => (p.includes(o.value) ? p.filter((v) => v !== o.value) : [...p, o.value]));
      return;
    }
    onSelect?.(o.value);
    close();
  };

  const moveTo = (i: number) => {
    setActiveKey(filtered[i]?.value ?? null);
    // Keeps the row in sight as the arrows walk past the bottom (or top) of the drawer.
    (rowRefs.current.get(filtered[i]?.value) as unknown as { scrollIntoView?: (o: object) => void } | undefined)?.scrollIntoView?.({ block: 'nearest' });
  };

  /** ↑ ↓ move the highlight, Enter takes it (Ctrl/⌘+Enter adds the ticked rows). True when the key was one of these. */
  const navKey = (key: string, ctrlKey: boolean | undefined, metaKey: boolean | undefined, stop: () => void) => {
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      stop();
      if (filtered.length) moveTo((current + (key === 'ArrowDown' ? 1 : -1) + filtered.length) % filtered.length);
      return true;
    }
    if (key === 'Enter') {
      stop();
      // Several being picked: Enter ticks the row, Ctrl/⌘+Enter adds what is ticked.
      if (multiple && (ctrlKey || metaKey)) {
        if (picked.length) {
          confirmPicked();
          close();
        }
      } else if (filtered[current]) pick(filtered[current]);
      else if (canCreate) {
        onCreate?.(typed);
        close();
      }
      return true;
    }
    return false;
  };

  const onSearchKey = (e: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
    const { key, ctrlKey, metaKey } = e.nativeEvent as TextInputKeyPressEventData & { ctrlKey?: boolean; metaKey?: boolean };
    navKey(key, ctrlKey, metaKey, () => (e as unknown as { preventDefault?: () => void }).preventDefault?.());
  };

  // Selecting text in the drawer (or clicking anywhere in it that isn't a control) takes the cursor out
  // of the search, and with it the keys. Pressed anywhere in the page that isn't a field or a button of
  // its own, they still move the highlight and take it, and the cursor goes back to the search.
  const navKeyRef = useRef(navKey);
  // The latest keys, kept after each render: not written while rendering.
  useEffect(() => {
    navKeyRef.current = navKey;
  });
  useEffect(() => {
    if (!WEB || !drawerOpen || !desktop || !showSearch || typeof document === 'undefined') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.isComposing) return;
      const el = e.target as HTMLElement | null;
      const search = searchRef.current as unknown as HTMLElement | null;
      if (el && search && (el === search || search.contains?.(el))) return;
      // A field takes its own keys; a button or link its own Enter.
      if (el?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
      if (e.key === 'Enter' && el?.closest?.('button, a[href], [role="button"], [role="link"], [role="tab"], [role="checkbox"]')) return;
      if (navKeyRef.current(e.key, e.ctrlKey, e.metaKey, () => e.preventDefault())) {
        window.getSelection?.()?.removeAllRanges();
        searchRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [drawerOpen, desktop, showSearch]);

  const createRow = canCreate ? (
    <Pressable
      onPress={() => {
        onCreate?.(typed);
        close();
      }}
      accessibilityRole="button"
      accessibilityLabel={createText}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: t.spacing.md,
        paddingVertical: t.spacing.md,
        paddingHorizontal: t.spacing.lg,
        minHeight: 52,
        backgroundColor: pressed ? t.c.card2 : 'transparent',
      })}
    >
      <Icon name="plus" size={20} color={t.c.primary} />
      <Text variant="body" weight="600" tone="primary" numberOfLines={1} style={{ flex: 1 }}>
        {createText}
      </Text>
    </Pressable>
  ) : !typed && onCreate && createPrompt && showSearch ? (
    // Nothing typed yet: the way to a new name, which is typed in the search above.
    <Pressable
      onPress={() => searchRef.current?.focus()}
      accessibilityRole="button"
      accessibilityLabel={createPrompt}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: t.spacing.md,
        paddingVertical: t.spacing.md,
        paddingHorizontal: t.spacing.lg,
        minHeight: 52,
        borderTopWidth: 0.5,
        borderTopColor: t.c.line,
        backgroundColor: pressed ? t.c.card2 : 'transparent',
      })}
    >
      <Icon name="plus" size={20} color={t.c.primary} />
      <Text variant="body" weight="600" tone="primary" numberOfLines={1} style={{ flex: 1 }}>
        {createPrompt}
      </Text>
    </Pressable>
  ) : null;

  if (dropdown && opener) {
    return (
      <SearchDropdown
        anchor={opener}
        options={options}
        value={value}
        onSelect={(v) => onSelect?.(v)}
        onClose={closeDropdown}
        loading={loading}
        emptyMessage={emptyMessage}
        subtitle={subtitle}
        label={title}
      />
    );
  }

  return (
    <Sheet
      visible={visible}
      onClose={close}
      title={title}
      subtitle={subtitle}
      // The keys it answers to, beside the title: only where there's a keyboard to press them.
      titleAside={
        desktop && WEB && showSearch ? (
          <KeyHints
            hints={[
              { keys: ['↑', '↓'], label: tr('common:component.keyMove') },
              { keys: ['Enter'], label: tr(counted ? 'common:component.keyAddOne' : multiple ? 'common:component.keyTick' : 'common:component.keySelect') },
              ...(multiple ? [{ keys: [onMac ? '⌘ + Enter' : 'Ctrl + Enter'], label: tr('common:component.keyAdd') }] : []),
            ]}
          />
        ) : undefined
      }
      footer={
        multiple ? (
          <View style={desktop ? { flexDirection: 'row-reverse', alignItems: 'center', gap: t.spacing.sm } : { gap: t.spacing.md }}>
            <Button
              title={confirmLabel ? confirmLabel(picked.length) : tr('common:action.done')}
              icon="check"
              disabled={picked.length === 0}
              fullWidth={!desktop}
              // Its hover hint; the search box does the listening (onSearchKey).
              shortcut="Enter"
              onPress={() => {
                confirmPicked();
                close();
              }}
            />
            {footer}
          </View>
        ) : (
          footer
        )
      }
      fillHeight={showSearch}
      // Always on, not only while a blocked row is listed: blocked rows often arrive after the
      // sheet opens, and switching it then rebuilds the sheet mid-slide, leaving it off-screen.
      ownToasts
      // On a desktop a list worth searching opens down the right edge, beside the form it fills;
      // a handful of options is a small dialog.
      desktopAs="drawer"
      onEndReached={onMore}
      header={
        showSearch || tabs?.length ? (
          <View style={{ paddingHorizontal: t.spacing.lg, paddingBottom: t.spacing.sm, gap: t.spacing.sm }}>
            {showSearch ? (
              <SearchBar
                inputRef={searchRef}
                // The full width of the sheet, the same margin each side: a page's search bar keeps its
                // narrower desktop cap, a picker's fills the drawer it sits in.
                style={{ maxWidth: '100%' }}
                value={query}
                onChangeText={(q) => {
                  setQuery(q);
                  onQueryChange?.(q);
                  // Filtered here, the new rows are already in: to the top. Searched on the server, the
                  // highlight stays put until the results come (see staleList).
                  if (onQueryChange) setStaleList((s) => s ?? listed);
                  else setActiveKey(null);
                }}
                onKeyPress={onSearchKey}
                placeholder={searchPlaceholder ?? tr('common:component.search')}
              />
            ) : null}
            {tabs?.length ? (
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: t.spacing.sm }} accessibilityRole="tablist">
                {tabs.map((tb) => {
                  const active = tb.key === tab;
                  return (
                    <Pressable
                      key={tb.key}
                      onPress={() => {
                        onTabChange?.(tb.key);
                        setActiveKey(null);
                      }}
                      accessibilityRole="tab"
                      accessibilityState={{ selected: active }}
                      accessibilityLabel={tb.label}
                      // The chip stays slim; the target reaches a finger's height.
                      hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                      style={(state) => {
                        const { hovered } = state as WebPressState;
                        return {
                          paddingHorizontal: t.spacing.md,
                          paddingVertical: 6,
                          borderRadius: t.radius.pill,
                          backgroundColor: active ? t.c.primary : hovered ? t.c.card2 : t.c.card,
                          borderWidth: active ? 0 : 1,
                          borderColor: t.c.line,
                        };
                      }}
                    >
                      <Text variant="caption" weight="600" style={{ color: active ? t.c.onPrimary : t.c.muted }}>
                        {tb.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
          </View>
        ) : null
      }
    >
      <ToastCapture intoRef={sheetToastRef} />

      {loading && filtered.length === 0 ? (
        <ActivityIndicator color={t.c.muted} style={{ padding: t.spacing.xl }} />
      ) : filtered.length === 0 ? (
        (createRow ?? <EmptyState icon="magnify" title={tr('common:component.noMatches')} message={emptyMessage ?? tr('common:component.noSearchMatch')} compact />)
      ) : (
        filtered.map((o, i) => {
          const checked = multiple && picked.includes(o.value);
          const selected = multiple ? checked : o.value === value;
          const count = counted ? countOf(o.value) : 0;
          // Only a desktop marks it: on a phone, with no arrow keys, a lit first row would read as picked.
          const lit = desktop && i === current;
          const row = (
            <Pressable
              key={counted ? undefined : o.value}
              ref={(node) => {
                if (node) rowRefs.current.set(o.value, node);
                else rowRefs.current.delete(o.value);
              }}
              disabled={o.disabled}
              onPress={() => pick(o)}
              // The mouse and the arrows move the same highlight, so only one row is ever lit.
              {...(WEB ? ({ onMouseEnter: () => setActiveKey(o.value) } as object) : null)}
              accessibilityRole={multiple && !counted ? 'checkbox' : 'button'}
              accessibilityState={multiple && !counted ? { checked, disabled: !!o.disabled || !!o.blocked } : { selected, disabled: !!o.disabled || !!o.blocked }}
              accessibilityLabel={count ? `${o.label}, ${count}` : o.label}
              accessibilityHint={o.blocked}
              style={(state) => {
                const { pressed } = state as WebPressState;
                return desktop
                  ? {
                      // A desktop's rows sit inset with rounded corners; the one the arrows (or the mouse)
                      // are on takes the brand tint and a bar down its left edge. Its text stays in line
                      // with the search box above.
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: t.spacing.md,
                      paddingVertical: t.spacing.sm + 2,
                      paddingHorizontal: t.spacing.lg - t.spacing.sm,
                      marginHorizontal: t.spacing.sm,
                      marginVertical: 1,
                      minHeight: 44,
                      borderRadius: t.radius.md,
                      // No hover shade of its own: the mouse moves the highlight (onMouseEnter), so one row
                      // is lit, never a hovered row beside the one the keys are on.
                      backgroundColor: lit ? t.c.chip : pressed ? t.c.card2 : 'transparent',
                      opacity: o.disabled ? 0.4 : o.blocked ? 0.55 : 1,
                      ...(count ? { paddingRight: STEPPER_ROOM } : null),
                      // A picked row is outlined in the brand colour, whether or not the highlight is on it:
                      // the tint and left bar are only where the keys or the mouse are.
                      // With a gap between rows, so two picked ones one under the other don't run their outlines together.
                      ...(counted ? { borderWidth: 1, borderColor: count ? t.c.primary : 'transparent', marginVertical: 4 } : null),
                    }
                  : {
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: t.spacing.md,
                      paddingVertical: t.spacing.md,
                      paddingHorizontal: t.spacing.lg,
                      minHeight: 52,
                      backgroundColor: pressed && !o.blocked && !o.disabled ? t.c.card2 : 'transparent',
                      opacity: o.disabled ? 0.4 : o.blocked ? 0.55 : 1,
                      ...(count ? { paddingRight: STEPPER_ROOM + t.spacing.sm } : null),
                      // A phone has no highlight to mistake it for: a picked row takes the tint.
                      ...(count && !pressed ? { backgroundColor: t.c.chip } : null),
                    };
              }}
            >
              {lit ? <View style={{ position: 'absolute', left: 0, top: 8, bottom: 8, width: 3, borderRadius: 2, backgroundColor: t.c.primary }} /> : null}
              {multiple && !counted ? (
                <Icon
                  name={checked ? 'checkbox-marked' : 'checkbox-blank-outline'}
                  size={22}
                  color={checked ? t.c.primary : t.c.muted}
                />
              ) : null}
              {tickStart && !multiple ? (
                <Icon name={selected ? 'check-circle-outline' : 'radiobox-blank'} size={22} color={selected ? t.c.good : t.c.lineStrong} />
              ) : null}
              {o.leading ?? (o.icon ? <Icon name={o.icon} size={20} color={t.c.muted} /> : null)}
              <View style={{ flex: 1, gap: 2 }}>
                <Text variant="body" weight={selected ? '600' : '400'} numberOfLines={1}>
                  {o.label}
                </Text>
                {o.description ? (
                  <Text variant="caption" tone="muted" numberOfLines={desktop ? 2 : 1}>
                    {o.description}
                  </Text>
                ) : null}
                {o.note ? (
                  <Text variant="caption" weight="600" tone={o.note.tone ?? 'muted'} numberOfLines={1}>
                    {o.note.text}
                  </Text>
                ) : null}
              </View>
              {o.trailing ? (
                <Text variant="caption" tone="muted">
                  {o.trailing}
                </Text>
              ) : null}
              {selected && !multiple && !tickStart ? <Icon name="check" size={19} color={t.c.primary} /> : null}
            </Pressable>
          );
          if (!counted) return row;
          // The − count + sit over the row's right end, beside it rather than inside it: a button in a button
          // is one control to a screen reader. Tapping the rest of the row adds one, as + does.
          return (
            <View key={o.value} style={{ position: 'relative' }}>
              {row}
              {count ? (
                <View style={{ position: 'absolute', top: 0, bottom: 0, right: desktop ? t.spacing.sm + 6 : t.spacing.lg, justifyContent: 'center' }}>
                  <CountStepper
                    count={count}
                    atMax={o.max !== undefined && count >= o.max}
                    onLess={() => remove(o)}
                    onMore={() => add(o)}
                    onClear={() => remove(o, true)}
                    lessLabel={`${tr('common:component.decreaseQuantity')}: ${o.label}`}
                    moreLabel={`${tr('common:component.increaseQuantity')}: ${o.label}`}
                    clearLabel={`${tr('common:component.removePicked')}: ${o.label}`}
                  />
                </View>
              ) : null}
            </View>
          );
        })
      )}
      {filtered.length > 0 ? createRow : null}
      {/* The next page comes by itself as the end is scrolled to (or when the list is too short to scroll). */}
      {filtered.length > 0 && loadingMore ? <ActivityIndicator color={t.c.muted} style={{ padding: t.spacing.lg }} /> : null}
    </Sheet>
  );
}
