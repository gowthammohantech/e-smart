import React, { useEffect, useRef, useState } from 'react';
import { Animated, Easing, Pressable, View, type StyleProp, type ViewStyle } from 'react-native';
import { Icon } from '@esmart/ui/components/Icon';
import { Text } from '@esmart/ui/components/Text';
import { Badge } from '@esmart/ui/components/Badge';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';

const DURATION = 220;

type Phase = 'closed' | 'opening' | 'open' | 'closing';

/**
 * Its children slide open and shut: the height eases from nothing to theirs (and back) as they fade in
 * (or out). Once open the height is their own again, so a field that grows (a ship-to address turned on,
 * a long note) still has room. `progress` (0 shut, 1 open) can drive something beside it, a chevron.
 */
export function Collapse({
  open,
  children,
  style,
  progress: shared,
}: {
  open: boolean;
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  progress?: Animated.Value;
}) {
  const own = useRef(new Animated.Value(open ? 1 : 0)).current;
  const progress = shared ?? own;
  const [phase, setPhase] = useState<Phase>(open ? 'open' : 'closed');
  const [height, setHeight] = useState(0);
  // The opening waits for the children's height; started once per opening.
  const started = useRef(false);

  useEffect(() => {
    if (open && (phase === 'closed' || phase === 'closing')) {
      started.current = false;
      setPhase('opening');
    } else if (!open && (phase === 'open' || phase === 'opening')) {
      setPhase('closing');
      Animated.timing(progress, { toValue: 0, duration: DURATION, easing: Easing.out(Easing.cubic), useNativeDriver: false }).start(({ finished }) => {
        if (finished) setPhase('closed');
      });
    }
    // Only the wish to open or shut starts a move; the phases it passes through don't.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (phase === 'closed') return null;
  const moving = phase === 'opening' || phase === 'closing';
  return (
    <Animated.View
      style={
        moving
          ? { height: progress.interpolate({ inputRange: [0, 1], outputRange: [0, height] }), opacity: progress, overflow: 'hidden' }
          : undefined
      }
    >
      <View
        onLayout={(e) => {
          const h = e.nativeEvent.layout.height;
          setHeight(h);
          if (phase === 'opening' && !started.current) {
            started.current = true;
            Animated.timing(progress, { toValue: 1, duration: DURATION, easing: Easing.out(Easing.cubic), useNativeDriver: false }).start(({ finished }) => {
              if (finished) setPhase('open');
            });
          }
        }}
        // While it moves the children keep their own height, laid over the box that grows or shrinks.
        style={[style, moving ? { position: 'absolute', left: 0, right: 0, top: 0 } : null]}
      >
        {children}
      </View>
    </Animated.View>
  );
}

/**
 * Fields a document rarely needs, closed to one line that sums up what is in them. Pressing the line
 * opens or closes it, sliding; it opens by itself when `open` turns true (something filled in, the
 * party's own default, a field to fix) and never closes by itself, so nothing typed into it disappears.
 */
export function FoldRow({
  title,
  summary,
  open: wantOpen,
  badge,
  children,
}: {
  title: string;
  summary?: string;
  open?: boolean;
  badge?: { label: string; tone: 'info' | 'danger' };
  children: React.ReactNode;
}) {
  const t = useTheme();
  const [open, setOpen] = useState(!!wantOpen);
  const progress = useRef(new Animated.Value(wantOpen ? 1 : 0)).current;
  useEffect(() => {
    if (wantOpen) setOpen(true);
  }, [wantOpen]);
  const danger = badge?.tone === 'danger';
  return (
    <View style={{ borderWidth: 1, borderColor: danger ? t.c.bad : t.c.line, borderRadius: t.radius.md, backgroundColor: t.c.card2 }}>
      <Pressable
        onPress={() => setOpen((o) => !o)}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={summary && !open ? `${title}: ${summary}` : title}
        style={({ pressed }) => ({
          flexDirection: 'row',
          alignItems: 'center',
          gap: t.spacing.sm,
          paddingHorizontal: t.spacing.md,
          paddingVertical: t.spacing.sm + 2,
          opacity: pressed ? 0.7 : 1,
        })}
      >
        <Text variant="small" weight="600">
          {title}
        </Text>
        {badge ? <Badge label={badge.label} tone={badge.tone} size="sm" /> : null}
        {!open && summary ? (
          <Text variant="small" tone="muted" numberOfLines={1} style={{ flex: 1, minWidth: 0 }}>
            {`· ${summary}`}
          </Text>
        ) : (
          <View style={{ flex: 1 }} />
        )}
        <Animated.View style={{ transform: [{ rotate: progress.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '180deg'] }) }] }}>
          <Icon name="chevron-down" size={18} color={t.c.muted} />
        </Animated.View>
      </Pressable>
      <Collapse open={open} progress={progress} style={{ paddingHorizontal: t.spacing.md, paddingBottom: t.spacing.md, gap: t.spacing.lg }}>
        {children}
      </Collapse>
    </View>
  );
}
