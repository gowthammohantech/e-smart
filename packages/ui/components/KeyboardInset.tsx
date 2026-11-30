import React, { useEffect, useState } from 'react';
import { Dimensions, Keyboard, Platform, View, type KeyboardEvent } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

/**
 * Keeps the app above the Android keyboard. An Android app drawn edge to edge (every app on recent
 * Expo / React Native) is no longer resized when the keyboard opens: it is drawn over the bottom of the
 * screen, hiding the fields and buttons there with no way to scroll to them. While it is open, the app
 * here ends at the keyboard's top edge instead, so each screen's scroll area shrinks, can be scrolled to
 * whatever it covered, and Android brings the focused field into view. Bottom sheets lift themselves
 * (they are windows of their own); iOS and the web are left as they are.
 */
export function KeyboardInset({ children }: { children: React.ReactNode }) {
  const [keyboard, setKeyboard] = useState<{ height: number; fromTop: number } | null>(null);
  // The keyboard's height as React Native reports it leaves out the navigation bar beneath it, which the
  // keyboard covers too in an edge-to-edge app: without it, the bottom of the screen (Lixi's message box,
  // a form's last field) stayed that much under the keyboard.
  const bar = useSafeAreaInsets().bottom;
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const onShow = (e: KeyboardEvent) =>
      setKeyboard({ height: e.endCoordinates.height, fromTop: Dimensions.get('window').height - e.endCoordinates.screenY });
    const show = Keyboard.addListener('keyboardDidShow', onShow);
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboard(null));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  if (Platform.OS !== 'android') return <>{children}</>;
  // How much of the window the keyboard covers: its height with the bar under it, or from its top edge down.
  const inset = keyboard ? Math.max(0, Math.round(Math.max(keyboard.height + bar, keyboard.fromTop))) : 0;
  return <View style={{ flex: 1, paddingBottom: inset }}>{children}</View>;
}
