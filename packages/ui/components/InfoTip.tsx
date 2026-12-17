import React, { useEffect, useRef, useState } from 'react';
import { Pressable, View } from 'react-native';
import { useTheme } from '../theme/ThemeProvider';
import { Icon } from './Icon';
import { Text } from './Text';

/**
 * A small (i) that tells more than its line has room for: the text shows in a card under it while
 * hovered (web), staying open while the pointer moves onto the card, or tapped open and shut (a phone).
 * For a sentence that explains, not one to act on.
 */
export function InfoTip({ text, label }: { text: string; label?: string }) {
  const t = useTheme();
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  // Leaving the (i) for the card crosses a small gap: wait a moment before closing, so it stays open.
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const enter = () => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current);
    setHovered(true);
  };
  const leave = () => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current);
    leaveTimer.current = setTimeout(() => setHovered(false), 150);
  };
  useEffect(() => () => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current);
  }, []);
  const open = hovered || pinned;
  return (
    // Over what comes after it in the form while open.
    <View style={{ position: 'relative', zIndex: open ? 20 : 0 }}>
      <Pressable
        onPress={() => setPinned((p) => !p)}
        onHoverIn={enter}
        onHoverOut={leave}
        onBlur={() => setPinned(false)}
        accessibilityRole="button"
        accessibilityLabel={label ?? text}
        accessibilityHint={text}
        hitSlop={6}
        style={{ width: 18, height: 18, alignItems: 'center', justifyContent: 'center' }}
      >
        <Icon name="information-outline" size={16} color={open ? t.c.primary : t.c.muted} />
      </Pressable>
      {open ? (
        // A card like the app's menus, not a black bubble; hovering it keeps it open.
        <Pressable
          onHoverIn={enter}
          onHoverOut={leave}
          onPress={() => setPinned(false)}
          accessible={false}
          style={{
            position: 'absolute',
            top: '100%',
            left: -8,
            marginTop: 6,
            width: 320,
            paddingHorizontal: t.spacing.md,
            paddingVertical: t.spacing.sm,
            borderRadius: t.radius.md,
            borderWidth: 1,
            borderColor: t.c.line,
            backgroundColor: t.c.paper,
            shadowColor: '#000',
            shadowOpacity: 0.1,
            shadowRadius: 12,
            shadowOffset: { width: 0, height: 4 },
            elevation: 4,
          }}
        >
          <Text variant="small" style={{ lineHeight: 19 }}>
            {text}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
