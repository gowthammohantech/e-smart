import React, { useEffect, useRef, useState } from 'react';
import { Animated, Easing, View, type StyleProp, type ViewStyle } from 'react-native';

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
  // Kept in state, not a ref: read while rendering (the height and fade below).
  const [own] = useState(() => new Animated.Value(open ? 1 : 0));
  const progress = shared ?? own;
  const [phase, setPhase] = useState<Phase>(open ? 'open' : 'closed');
  const [height, setHeight] = useState(0);
  // The opening waits for the children's height; started once per opening.
  const started = useRef(false);
  const startOpening = () => {
    if (started.current) return;
    started.current = true;
    Animated.timing(progress, { toValue: 1, duration: DURATION, easing: Easing.out(Easing.cubic), useNativeDriver: false }).start(({ finished }) => {
      if (finished) setPhase('open');
    });
  };

  // Only the wish to open or shut starts a move; the phases it passes through don't. Followed as it
  // changes, while rendering, rather than set from an effect.
  const [lastOpen, setLastOpen] = useState(open);
  if (open !== lastOpen) {
    setLastOpen(open);
    if (open && (phase === 'closed' || phase === 'closing')) setPhase('opening');
    else if (!open && (phase === 'open' || phase === 'opening')) setPhase('closing');
  }

  useEffect(() => {
    if (phase === 'closing') {
      started.current = false;
      const shut = Animated.timing(progress, { toValue: 0, duration: DURATION, easing: Easing.out(Easing.cubic), useNativeDriver: false });
      shut.start(({ finished }) => {
        if (finished) setPhase('closed');
      });
      // Opened again before it shut: the closing stops where it is.
      return () => shut.stop();
    }
    // Reopened mid-close, the children are already laid out and their height known: no layout comes to start it.
    if (phase === 'opening' && height > 0) startOpening();
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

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
          if (phase === 'opening') startOpening();
        }}
        // While it moves the children keep their own height, laid over the box that grows or shrinks.
        style={[style, moving ? { position: 'absolute', left: 0, right: 0, top: 0 } : null]}
      >
        {children}
      </View>
    </Animated.View>
  );
}
