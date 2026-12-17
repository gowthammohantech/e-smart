import React, { useState } from 'react';
import { Pressable, View } from 'react-native';
import { useTheme } from '../theme/ThemeProvider';
import { Icon } from './Icon';
import { Text } from './Text';

/**
 * A small (i) that tells more than its line has room for: the text shows in a bubble under it while
 * hovered (web), or tapped open and shut (a phone). For a sentence that explains, not one to act on.
 */
export function InfoTip({ text, label }: { text: string; label?: string }) {
  const t = useTheme();
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const open = hovered || pinned;
  return (
    // Over what comes after it in the form while open.
    <View style={{ position: 'relative', zIndex: open ? 20 : 0 }}>
      <Pressable
        onPress={() => setPinned((p) => !p)}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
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
        <View
          pointerEvents="none"
          style={{
            position: 'absolute',
            top: '100%',
            left: -8,
            marginTop: 6,
            width: 320,
            maxWidth: 320,
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderRadius: 6,
            backgroundColor: t.c.text,
          }}
        >
          <Text style={{ color: t.c.bg, fontSize: 12, lineHeight: 17, fontWeight: '500' }}>{text}</Text>
        </View>
      ) : null}
    </View>
  );
}
