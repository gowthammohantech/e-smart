import React, { useCallback, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent, Pressable, type ScrollView, StyleSheet, View } from 'react-native';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';
import { Icon } from './Icon';
import { useTheme } from '../theme/ThemeProvider';

/**
 * Watches a scroll view for what lies below its fold. Spread `scrollProps` on the
 * ScrollView; `more` holds while there is still something under the bottom edge.
 */
export function useScrollCue() {
  const ref = useRef<ScrollView>(null);
  const size = useRef({ view: 0, content: 0, y: 0 });
  const [more, setMore] = useState(false);
  const update = () => {
    const s = size.current;
    setMore(s.content - s.view - s.y > 8);
  };
  const scrollProps = {
    ref,
    scrollEventThrottle: 32,
    onLayout: (e: LayoutChangeEvent) => {
      size.current.view = e.nativeEvent.layout.height;
      update();
    },
    onContentSizeChange: (_w: number, h: number) => {
      size.current.content = h;
      update();
    },
    onScroll: (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      size.current.y = e.nativeEvent.contentOffset.y;
      update();
    },
  };
  // Most of a view further down, so the last item seen stays in sight as a landmark.
  const scrollDown = () => {
    const s = size.current;
    ref.current?.scrollTo({ y: Math.min(s.y + s.view * 0.8, s.content - s.view), animated: true });
  };
  // A scroll view that unmounts with the view around it (a closed sheet) comes back at the top.
  const reset = useCallback(() => {
    size.current = { view: 0, content: 0, y: 0 };
  }, []);
  return { more, scrollProps, scrollDown, reset };
}

/**
 * The bottom of a list that runs on past its box: the last row fades out and a
 * round arrow asks to be pressed, so nobody takes what shows for all there is.
 * Gone once the list is scrolled to its end.
 */
export function ScrollCue({ visible, onPress }: { visible: boolean; onPress: () => void }) {
  const t = useTheme();
  const { t: tr } = useTranslation(['common']);
  const gid = `cue${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  if (!visible) return null;
  return (
    <View pointerEvents="box-none" style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 44, alignItems: 'center', justifyContent: 'flex-end', paddingBottom: 6 }}>
      <Svg pointerEvents="none" style={StyleSheet.absoluteFill} width="100%" height="100%">
        <Defs>
          <LinearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0" stopColor={t.c.paper} stopOpacity={0} />
            <Stop offset="0.7" stopColor={t.c.paper} stopOpacity={1} />
          </LinearGradient>
        </Defs>
        <Rect x="0" y="0" width="100%" height="100%" fill={`url(#${gid})`} />
      </Svg>
      <Pressable
        onPress={onPress}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={tr('common:component.scrollMore')}
        style={({ pressed }) => [
          { width: 26, height: 26, borderRadius: 13, alignItems: 'center', justifyContent: 'center', backgroundColor: pressed ? t.c.card2 : t.c.paper, borderWidth: 1, borderColor: t.c.line },
          t.shadow.card,
        ]}
      >
        <Icon name="chevron-down" size={18} color={t.c.muted} />
      </Pressable>
    </View>
  );
}
