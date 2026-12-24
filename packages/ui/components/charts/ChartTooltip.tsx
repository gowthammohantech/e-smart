import React, { useEffect, useRef, useState } from 'react';
import { Platform, View, type StyleProp, type ViewStyle } from 'react-native';
import { useTheme } from '../../theme/ThemeProvider';
import { Text } from '../Text';

/** What the box says: a heading (the period, the slice) over one row per series. */
export type ChartTip = {
  title: string;
  rows: { color?: string; label?: string; value: string; tone?: 'good' | 'bad' }[];
};

/** Room between the cursor and the box. */
const OFFSET = 14;

/**
 * A chart's hover box, as the admin panel's charts have it: it floats beside the cursor and follows it
 * while `tip` is set (the chart sets it for the bar or slice under the pointer). In a browser only:
 * a phone has no pointer, and its charts name what is tapped above them instead.
 */
export function ChartTooltip({ tip, children, style }: { tip: ChartTip | null; children: React.ReactNode; style?: StyleProp<ViewStyle> }) {
  const area = useRef<View>(null);
  return (
    <View ref={area} style={style}>
      {children}
      {/* Always following the pointer, so the box is in place the moment a bar is hovered. */}
      {Platform.OS === 'web' ? <Floating area={area} tip={tip} /> : null}
    </View>
  );
}

/** The box itself, alone in following the pointer, so the chart doesn't draw again at each move. */
function Floating({ area, tip }: { area: React.RefObject<View | null>; tip: ChartTip | null }) {
  const t = useTheme();
  const [at, setAt] = useState<{ x: number; y: number; width: number; height: number } | null>(null);
  const [box, setBox] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const el = area.current as unknown as HTMLElement | null;
    if (!el?.addEventListener) return;
    const move = (e: MouseEvent) => {
      const r = el.getBoundingClientRect();
      setAt({ x: e.clientX - r.left, y: e.clientY - r.top, width: r.width, height: r.height });
    };
    const leave = () => setAt(null);
    el.addEventListener('mousemove', move);
    el.addEventListener('mouseleave', leave);
    return () => {
      el.removeEventListener('mousemove', move);
      el.removeEventListener('mouseleave', leave);
    };
  }, [area]);
  if (!at || !tip) return null;
  // Right of the cursor and above it; to its left near the right edge, below it near the top.
  const right = at.x + OFFSET;
  const left = right + box.width > at.width ? Math.max(0, at.x - OFFSET - box.width) : right;
  const above = at.y - OFFSET - box.height;
  const top = above < 0 ? at.y + OFFSET : above;
  return (
    <View
      pointerEvents="none"
      onLayout={(e) => {
        const { width, height } = e.nativeEvent.layout;
        if (width !== box.width || height !== box.height) setBox({ width, height });
      }}
      style={[
        {
          position: 'absolute',
          left,
          top,
          zIndex: 10,
          // Hidden for the first frame, until its size is known and it can be placed.
          opacity: box.width ? 1 : 0,
          minWidth: 140,
          gap: 4,
          paddingHorizontal: t.spacing.md,
          paddingVertical: t.spacing.sm,
          borderRadius: t.radius.sm,
          borderWidth: 1,
          borderColor: t.c.line,
          backgroundColor: t.c.paper,
        },
        t.shadow.card,
      ]}
    >
      <Text variant="micro" tone="muted" numberOfLines={1}>
        {tip.title}
      </Text>
      {tip.rows.map((r, i) => (
        <View key={`${r.label ?? ''}-${i}`} style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          {r.color ? <View style={{ width: 8, height: 8, borderRadius: 2, backgroundColor: r.color }} /> : null}
          {r.label ? (
            <Text variant="caption" tone="muted" numberOfLines={1}>
              {r.label}
            </Text>
          ) : null}
          <Text variant="small" weight="700" tone={r.tone} numberOfLines={1} style={{ marginLeft: 'auto', paddingLeft: t.spacing.md, fontVariant: ['tabular-nums'] }}>
            {r.value}
          </Text>
        </View>
      ))}
    </View>
  );
}
