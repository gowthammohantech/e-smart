import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, Pressable, View } from 'react-native';
import Svg, { Circle, G, Path } from 'react-native-svg';
import { useTheme } from '../../theme/ThemeProvider';
import { Text } from '../Text';
import { ChartTooltip, type ChartTip } from './ChartTooltip';
import { Money, zero } from '@esmart/core/lib/money';
import { formatCompactMoney, formatMoney } from '@esmart/core/lib/format';
import { seriesPalette } from '../../theme/chartColors';

export type DonutSlice = { label: string; value: Money };

function arcPath(cx: number, cy: number, r: number, startAngle: number, endAngle: number, thickness: number): string {
  const rad = (deg: number) => ((deg - 90) * Math.PI) / 180;
  const outer = r;
  const inner = r - thickness;
  const largeArc = endAngle - startAngle > 180 ? 1 : 0;

  const x1 = cx + outer * Math.cos(rad(startAngle));
  const y1 = cy + outer * Math.sin(rad(startAngle));
  const x2 = cx + outer * Math.cos(rad(endAngle));
  const y2 = cy + outer * Math.sin(rad(endAngle));
  const x3 = cx + inner * Math.cos(rad(endAngle));
  const y3 = cy + inner * Math.sin(rad(endAngle));
  const x4 = cx + inner * Math.cos(rad(startAngle));
  const y4 = cy + inner * Math.sin(rad(startAngle));

  return [
    `M ${x1} ${y1}`,
    `A ${outer} ${outer} 0 ${largeArc} 1 ${x2} ${y2}`,
    `L ${x3} ${y3}`,
    `A ${inner} ${inner} 0 ${largeArc} 0 ${x4} ${y4}`,
    'Z',
  ].join(' ');
}

/**
 * Composition of a whole. Slices take categorical slots in fixed order;
 * anything past the palette folds into a single "Other" slice rather than
 * generating new hues. A legend is always present, so identity is never
 * carried by colour alone. A caller that must show every slice (`maxSlices`
 * past the palette) gets the palette again from its start; the legend and the
 * centre (on hover or press) name each one.
 *
 * Hovering a slice or its legend row (in a browser), or pressing it, names it
 * in the centre: its share, or with `valueAs="amount"` its amount, which the
 * legend then shows too. Hovering a slice also floats its name, amount and share
 * beside the cursor (ChartTooltip).
 */
export function DonutChart({
  slices,
  size = 148,
  thickness = 22,
  centerLabel,
  maxSlices = 6,
  valueAs = 'percent',
}: {
  slices: DonutSlice[];
  size?: number;
  thickness?: number;
  centerLabel?: string;
  maxSlices?: number;
  valueAs?: 'percent' | 'amount';
}) {
  const t = useTheme();
  const { t: tr } = useTranslation(['common']);
  const [selected, setSelected] = useState<number | null>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  const palette = seriesPalette(t.scheme);
  const colorAt = (i: number) => palette[i % palette.length];
  const toggle = (i: number) => setSelected((s) => (s === i ? null : i));
  // A slice's own handlers. In a browser react-native-svg hands plain DOM events to the <path>; its
  // onPress would add responder props the <path> doesn't know (console errors). A phone has no
  // pointer to hover with, so it gets onPress alone.
  const sliceProps = (i: number) =>
    (Platform.OS === 'web'
      ? { onClick: () => toggle(i), onMouseEnter: () => setHovered(i), onMouseLeave: () => setHovered(null) }
      : { onPress: () => toggle(i) }) as object;

  const sorted = slices.filter((s) => s.value.minor > 0).sort((a, b) => b.value.minor - a.value.minor);
  const currency = sorted[0]?.value.currency ?? 'INR';

  const shown: DonutSlice[] =
    sorted.length > maxSlices
      ? [
          ...sorted.slice(0, maxSlices - 1),
          {
            label: tr('common:component.other'),
            value: {
              minor: sorted.slice(maxSlices - 1).reduce((a, s) => a + s.value.minor, 0),
              currency,
            },
          },
        ]
      : sorted;

  const total = shown.reduce((a, s) => a + s.value.minor, 0);

  if (total <= 0) {
    return (
      <View style={{ height: size, alignItems: 'center', justifyContent: 'center' }}>
        <Text variant="small" tone="muted">{tr('common:component.noChartData')}</Text>
      </View>
    );
  }

  const cx = size / 2;
  const cy = size / 2;
  const radius = size / 2 - 2;
  // A 2px surface gap keeps adjacent fills from touching.
  const gapDeg = shown.length > 1 ? 1.6 : 0;

  // Each slice starts where the sum of the preceding sweeps ends.
  const sweeps = shown.map((s) => (s.value.minor / total) * 360);
  const arcs = shown.map((slice, index) => {
    const cursor = sweeps.slice(0, index).reduce((a, b) => a + b, 0);
    const start = cursor + gapDeg / 2;
    // A lone slice is the whole ring: an arc of a full 360° starts and ends on the same point and
    // draws nothing, so it stops a hair short.
    const end = Math.min(cursor + sweeps[index] - gapDeg / 2, start + 359.99);
    return { slice, index, start, end: Math.max(start + 0.4, end) };
  });

  // A hover wins over a pressed slice while it lasts.
  const focus = hovered ?? selected;
  const active = focus != null ? shown[focus] : null;
  const activePct = active ? Math.round((active.value.minor / total) * 100) : 100;
  const dim = (i: number) => (focus == null || focus === i ? 1 : 0.35);
  // The box beside the cursor, while it is over a slice (a legend row's hover dims the ring alone).
  const hoveredSlice = hovered != null ? shown[hovered] : undefined;
  const tip: ChartTip | null = hoveredSlice
    ? {
        title: hoveredSlice.label,
        rows: [{ color: colorAt(hovered!), value: `${formatMoney(hoveredSlice.value)} · ${Math.round((hoveredSlice.value.minor / total) * 100)}%` }],
      }
    : null;

  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.lg }}>
      <ChartTooltip tip={tip}>
        <Svg width={size} height={size}>
          <G>
            {arcs.map((a) => (
              <Path
                key={a.index}
                d={arcPath(cx, cy, radius, a.start, a.end, thickness)}
                fill={colorAt(a.index)}
                opacity={dim(a.index)}
                {...sliceProps(a.index)}
              />
            ))}
            <Circle cx={cx} cy={cy} r={radius - thickness - 1} fill={t.c.card} />
          </G>
        </Svg>
        <View
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            top: 0,
            bottom: 0,
            alignItems: 'center',
            justifyContent: 'center',
            // Inside the ring, so a long name is cut short rather than drawn over the slices.
            paddingHorizontal: thickness + 6,
          }}
          pointerEvents="none"
        >
          <Text variant="title" weight="700" numberOfLines={1}>
            {active ? (valueAs === 'amount' ? formatCompactMoney(active.value) : `${activePct}%`) : formatCompactMoney({ minor: total, currency })}
          </Text>
          <Text variant="micro" tone="muted" numberOfLines={1}>
            {active ? active.label : (centerLabel ?? tr('common:totals.total'))}
          </Text>
        </View>
      </ChartTooltip>

      <View style={{ flex: 1, gap: 7 }}>
        {shown.map((s, i) => {
          const pct = Math.round((s.value.minor / total) * 100);
          return (
            <Pressable
              key={`${s.label}-${i}`}
              onPress={() => toggle(i)}
              onHoverIn={() => setHovered(i)}
              onHoverOut={() => setHovered(null)}
              accessibilityRole="button"
              accessibilityState={{ selected: selected === i }}
              accessibilityLabel={tr('common:component.chartSlice', { label: s.label, amount: formatMoney(s.value), percent: pct })}
              style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.sm }}
            >
              <View
                style={{
                  width: 9,
                  height: 9,
                  borderRadius: 2,
                  backgroundColor: colorAt(i),
                  opacity: dim(i),
                }}
              />
              <Text variant="caption" style={{ flex: 1 }} numberOfLines={1}>
                {s.label}
              </Text>
              <Text variant="caption" tone="muted" weight="600">
                {valueAs === 'amount' ? formatCompactMoney(s.value) : `${pct}%`}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function emptyMoney(currency: string): Money {
  return zero(currency);
}
