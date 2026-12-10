import React, { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, Pressable, StyleProp, TextInput, TextInputProps, ViewStyle } from 'react-native';
import { Icon } from './Icon';
import { useTheme } from '../theme/ThemeProvider';
import { FieldBox, WEB_INPUT_RESET, webFocusHalo } from './Field';
import { SEARCH_MAX_WIDTH, useIsDesktop } from '../theme/breakpoints';

export function SearchBar({
  value,
  onChangeText,
  placeholder,
  style,
  autoFocus,
  onSubmitEditing,
  right,
  compact,
  inputRef: passedRef,
  onKeyPress,
}: {
  value: string;
  onChangeText: (v: string) => void;
  placeholder?: string;
  style?: StyleProp<ViewStyle>;
  autoFocus?: boolean;
  onSubmitEditing?: () => void;
  right?: React.ReactNode;
  /** Opt-in: a desktop toolbar's height (38) instead of 44, to sit level with its buttons. */
  compact?: boolean;
  /** A handle on the input, for a screen that puts the cursor in it. */
  inputRef?: React.RefObject<TextInput | null>;
  /** Keys pressed in the box, e.g. arrows that move through a list under it. */
  onKeyPress?: TextInputProps['onKeyPress'];
}) {
  const t = useTheme();
  const { t: tr } = useTranslation(['common']);
  const [focused, setFocused] = useState(false);
  const desktop = useIsDesktop();
  const small = !!compact && desktop;
  // Only a browser shows focus on the bar; a phone keeps its look while typing.
  const webFocused = Platform.OS === 'web' && focused;
  const ownRef = useRef<TextInput | null>(null);
  const inputRef = passedRef ?? ownRef;
  return (
    <FieldBox
      inputRef={inputRef}
      style={[
        {
          flexDirection: 'row',
          alignItems: 'center',
          gap: t.spacing.sm,
          backgroundColor: t.c.card2,
          borderRadius: t.radius.md,
          borderWidth: 1,
          borderColor: webFocused ? t.c.primary : t.c.inputBorder,
          paddingHorizontal: t.spacing.md,
          height: small ? 38 : 44,
          // A desktop search box is sized for a name, not the page; a screen can still set its own.
          maxWidth: desktop ? SEARCH_MAX_WIDTH : undefined,
          ...webFocusHalo(t, webFocused),
        },
        style,
      ]}
    >
      <Icon name="magnify" size={small ? 17 : 19} color={t.c.muted} />
      <TextInput
        ref={inputRef}
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder ?? tr('common:component.search')}
        placeholderTextColor={t.c.muted}
        autoFocus={autoFocus}
        onSubmitEditing={onSubmitEditing}
        onKeyPress={onKeyPress}
        returnKeyType="search"
        autoCorrect={false}
        accessibilityLabel={placeholder}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        style={{ flex: 1, color: t.c.text, fontSize: t.fontSize.body, ...WEB_INPUT_RESET }}
      />
      {value.length > 0 ? (
        <Pressable onPress={() => onChangeText('')} hitSlop={8} accessibilityRole="button" accessibilityLabel={tr('common:component.clearSearch')}>
          <Icon name="close-circle" size={17} color={t.c.muted} />
        </Pressable>
      ) : null}
      {right}
    </FieldBox>
  );
}
