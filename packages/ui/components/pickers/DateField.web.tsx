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

/** Longest each part may be: DD, MM, YYYY. */
const PART = [2, 2, 4];

/**
 * An edit to a whole DD/MM/YYYY in place, each part on its own: deleting the 9 of 29/12/2017 leaves
 * 2/12/2017, not 21/22/017. A digit typed into a full part takes the place of the one after the
 * caret. Returns the text and where the caret goes, or null when the edit is not one of these.
 */
function editParts(raw: string, previous: string, caret: number): { text: string; caret: number } | null {
  const before = previous.split('/').length;
  const now = raw.split('/');
  // A slash deleted from a whole date: keep the date and step the caret over the slash.
  if (before === 3 && now.length === 2 && raw.length === previous.length - 1) return { text: previous, caret };
  if (now.length !== 3) return null;
  let at = 0;
  let moved = caret;
  const parts = now.map((part, i) => {
    let digits = part.replace(/\D/g, '');
    const inPart = caret >= at && caret <= at + part.length ? caret - at : -1;
    if (digits.length > PART[i]) {
      const extra = digits.length - PART[i];
      if (inPart >= 0 && inPart < part.length) digits = part.slice(0, inPart).replace(/\D/g, '') + part.slice(inPart + extra).replace(/\D/g, '');
      else {
        digits = digits.slice(0, PART[i]);
        if (inPart >= 0) moved -= extra;
      }
    }
    at += part.length + 1;
    return digits.slice(0, PART[i]);
  });
  return { text: parts.join('/'), caret: Math.max(0, moved) };
}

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

  const typed = (raw: string, caret: number) => {
    // A whole date is edited part by part; one still being typed fills in from the left.
    const inPlace = editParts(raw, text, caret);
    // The box is rewritten, which would put the caret at the end: put it back after this frame.
    if (inPlace) {
      const at = inPlace.caret;
      requestAnimationFrame(() => box.current?.setSelectionRange(at, at));
    }
    const next = inPlace ? inPlace.text : masked(raw.replace(/\D/g, '').slice(0, 8));
    setText(next);
    const [dd = '', mm = '', yyyy = ''] = next.split('/');
    if (dd.length < 2 || mm.length < 2 || yyyy.length < 4) return setStray(false);
    const iso = isoOf(dd + mm + yyyy);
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
          onChange={(e) => typed(e.target.value, e.target.selectionStart ?? e.target.value.length)}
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
