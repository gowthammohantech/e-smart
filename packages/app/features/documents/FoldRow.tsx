import React, { useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';
import { Icon } from '@esmart/ui/components/Icon';
import { Text } from '@esmart/ui/components/Text';
import { Badge } from '@esmart/ui/components/Badge';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';

/**
 * Fields a document rarely needs, closed to one line that sums up what is in them. Pressing the line
 * opens or closes it; it opens by itself when `open` turns true (something filled in, the party's own
 * default, a field to fix) and never closes by itself, so nothing typed into it disappears.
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
  useEffect(() => {
    if (wantOpen) setOpen(true);
  }, [wantOpen]);
  const danger = badge?.tone === 'danger';
  return (
    <View style={{ borderWidth: 1, borderColor: danger ? t.c.bad : t.c.line, borderRadius: t.radius.md, backgroundColor: t.c.card }}>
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
        <Icon name={open ? 'chevron-up' : 'chevron-down'} size={18} color={t.c.muted} />
      </Pressable>
      {open ? <View style={{ paddingHorizontal: t.spacing.md, paddingBottom: t.spacing.md, gap: t.spacing.lg }}>{children}</View> : null}
    </View>
  );
}
