import React, { useEffect, useState } from 'react';
import { Dimensions, Keyboard, Platform, View, type KeyboardEvent } from 'react-native';

/**
 * Keeps the app above the Android keyboard. An Android app drawn edge to edge (every app on recent
 * Expo / React Native) is no longer resized when the keyboard opens: it is drawn over the bottom of the
 * screen, hiding the fields and buttons there with no way to scroll to them. While it is open, the app
 * here ends at the keyboard's top edge instead, so each screen's scroll area shrinks, can be scrolled to
 * whatever it covered, and Android brings the focused field into view. Bottom sheets lift themselves
 * (they are windows of their own); iOS and the web are left as they are.
 */
export function KeyboardInset({ children }: { children: React.ReactNode }) {
  const [inset, setInset] = useState(0);
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    // How much of the window the keyboard covers, its height or, edge to edge, from its top to the bottom.
    const onShow = (e: KeyboardEvent) => {
      const fromTop = Dimensions.get('window').height - e.endCoordinates.screenY;
      setInset(Math.max(0, Math.round(Math.max(e.endCoordinates.height, fromTop))));
    };
    const show = Keyboard.addListener('keyboardDidShow', onShow);
    const hide = Keyboard.addListener('keyboardDidHide', () => setInset(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  if (Platform.OS !== 'android') return <>{children}</>;
  return <View style={{ flex: 1, paddingBottom: inset }}>{children}</View>;
}
