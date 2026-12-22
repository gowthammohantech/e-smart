import React, { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleProp, View, ViewStyle } from 'react-native';
import { Icon } from '../Icon';
import { useTheme } from '../../theme/ThemeProvider';
import { useIsDesktop } from '../../theme/breakpoints';
import { FieldShell, useFieldA11y, webFocusHalo } from '../Field';
import { focusRing, type WebPressState } from '../../theme/interaction';
import { toISODate } from '@esmart/core/lib/date';

/** `2026-11-25` → `25/11/2026`, as the field shows it. */
const shown = (iso: string) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '');

/** Digits typed, with the slashes put in: `2511` → `25/11`. */
const masked = (digits: string) => [digits.slice(0, 2), digits.slice(2, 4), digits.slice(4, 8)].filter(Boolean).join('/');

/** `25112026` → `2026-11-25` when it is a real day (no 31/02), else undefined. */
function isoOf(digits: string): string | undefined {
  if (digits.length !== 8) return undefined;
  const iso = `${digits.slice(4, 8)}-${digits.slice(2, 4)}-${digits.slice(0, 2)}`;
  const d = new Date(`${iso}T00:00:00`);
  return !Number.isNaN(d.getTime()) && toISODate(d) === iso ? iso : undefined;
}

/**
 * A date typed as DD/MM/YYYY, whatever the computer's region (the browser's own date box
 * follows it, and shows 11/25/2026 on a US system). The calendar button opens the browser's
 * calendar on a hidden date input. Same props as DateField.tsx, so screens don't know which
 * one they got.
 *
 * Both ways in show: the box has a text cursor and a tooltip giving the format, and the
 * calendar is a tinted button at the start, set off by a divider, not a grey icon that reads
 * as decoration. It stays at the start because the browser opens its calendar from the
 * field's left edge, so the calendar drops down under the button that opened it. Alt+Down (or F4) opens the calendar from the keyboard; the button stays out
 * of the tab order so a form tabs from date to date.
 */
export function DateField({
  label,
  value,
  onChange,
  required,
  hint,
  error,
  minimumDate,
  maximumDate,
  containerStyle,
}: {
  label?: string;
  value: string;
  onChange: (iso: string) => void;
  required?: boolean;
  hint?: string;
  error?: string;
  minimumDate?: Date;
  maximumDate?: Date;
  /** Around the label and the box, as on the other fields (e.g. a desktop width). */
  containerStyle?: StyleProp<ViewStyle>;
}) {
  const t = useTheme();
  const { t: tr } = useTranslation(['common']);
  const desktop = useIsDesktop();
  const [focused, setFocused] = useState(false);
  const day = value ? value.slice(0, 10) : '';
  // What is in the box while typing; the date itself only changes once a whole, allowed day is in.
  const [text, setText] = useState(shown(day));
  // A whole date that isn't a real day, or is outside min and max: shown in red, never passed on;
  // leaving the field puts the last good date back.
  const [stray, setStray] = useState(false);
  const min = minimumDate ? toISODate(minimumDate) : undefined;
  const max = maximumDate ? toISODate(maximumDate) : undefined;
  const allowed = (iso: string) => (!min || iso >= min) && (!max || iso <= max);

  // A date set from outside (a default, the calendar, a reset) shows when not mid-typing.
  const [seen, setSeen] = useState({ day, focused });
  if (seen.day !== day || seen.focused !== focused) {
    setSeen({ day, focused });
    if (!focused) setText(shown(day));
  }

  const a11y = useFieldA11y({ error, hint, required });
  const picker = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLInputElement>(null);
  const openCalendar = () => {
    const el = picker.current as (HTMLInputElement & { showPicker?: () => void }) | null;
    try {
      el?.showPicker?.();
    } catch {
      // Some browsers refuse outside a direct click: the date can still be typed.
      box.current?.focus();
    }
  };

  const typed = (raw: string) => {
    const digits = raw.replace(/\D/g, '').slice(0, 8);
    setText(masked(digits));
    if (digits.length < 8) return setStray(false);
    const iso = isoOf(digits);
    if (iso && allowed(iso)) {
      setStray(false);
      onChange(iso);
    } else setStray(true);
  };

  return (
    <FieldShell style={containerStyle} label={label} required={required} hint={hint} error={error} messageId={a11y.messageId}>
      {/* A click anywhere in the box but the calendar button puts the caret in the date. */}
      <Pressable
        onPress={() => {
          if (box.current && document.activeElement !== box.current) box.current.focus();
        }}
        accessible={false}
        focusable={false}
        // Out of the Tab order: react-native-web's Pressable sets its own tab index over focusable.
        tabIndex={-1}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: t.spacing.sm,
          // Matches TextField: outlined white on a desktop, filled on a phone.
          backgroundColor: desktop ? t.c.paper : t.c.card2,
          borderRadius: t.radius.md,
          borderWidth: 1,
          borderColor: error || stray ? t.c.bad : focused ? t.c.primary : t.c.inputBorder,
          // The calendar button sits near the edge, its own padding making up the rest.
          paddingLeft: 4,
          paddingRight: t.spacing.md,
          height: desktop ? 40 : 48,
          position: 'relative',
          cursor: 'text',
          ...webFocusHalo(t, focused && !error && !stray),
        } as ViewStyle}
      >
        <Pressable
          onPress={openCalendar}
          accessibilityRole="button"
          accessibilityLabel={tr('common:component.openCalendar')}
          {...({ tabIndex: -1 } as object)}
          style={(state) => {
            const { hovered, pressed, focused: ringed } = state as WebPressState;
            return {
              width: desktop ? 32 : 40,
              height: desktop ? 30 : 38,
              borderRadius: t.radius.sm,
              alignItems: 'center',
              justifyContent: 'center',
              // A tinted button, firmer under the pointer, so it reads as something to press.
              backgroundColor: `${t.c.primary}${pressed ? '3D' : hovered ? '29' : '14'}`,
              cursor: 'pointer',
              ...focusRing(t, ringed),
            } as ViewStyle;
          }}
        >
          <Icon name="calendar-outline" size={18} color={t.c.primary} />
        </Pressable>
        {/* Splits the box: pick on the left, type on the right. */}
        <View style={{ width: 1, alignSelf: 'stretch', marginVertical: desktop ? 8 : 10, backgroundColor: t.c.line }} />
        {/* The browser's calendar, opened from the button; the box beside it is what shows. */}
        <input
          ref={picker}
          type="date"
          tabIndex={-1}
          aria-hidden
          value={day}
          min={min}
          max={max}
          onChange={(e) => {
            const next = e.target.value;
            if (!next || !allowed(next)) return;
            setStray(false);
            setText(shown(next));
            onChange(next);
          }}
          style={{ position: 'absolute', left: 0, bottom: 0, width: 1, height: 1, opacity: 0, border: 'none', padding: 0, pointerEvents: 'none' }}
        />
        <input
          ref={box}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          placeholder="DD/MM/YYYY"
          title={tr('common:component.typeOrPickDate', { format: 'DD/MM/YYYY' })}
          aria-label={label ?? tr('common:component.date')}
          aria-keyshortcuts="Alt+ArrowDown"
          required={required}
          aria-invalid={error || stray ? true : undefined}
          aria-describedby={a11y.inputProps['aria-describedby']}
          value={text}
          onChange={(e) => typed(e.target.value)}
          onKeyDown={(e) => {
            if ((e.altKey && e.key === 'ArrowDown') || e.key === 'F4') {
              e.preventDefault();
              openCalendar();
            }
          }}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            setStray(false);
            setText(shown(day));
          }}
          style={{
            flex: 1,
            minWidth: 0,
            border: 'none',
            // The box around it shows focus; the browser's own outline would double it.
            outline: 'none',
            background: 'transparent',
            color: t.c.text,
            fontSize: t.fontSize.body,
            // RN Web sets the font on Text only, so a raw input needs it spelled out.
            fontFamily: t.fontFamily,
            fontVariantNumeric: 'tabular-nums',
          }}
        />
      </Pressable>
    </FieldShell>
  );
}
