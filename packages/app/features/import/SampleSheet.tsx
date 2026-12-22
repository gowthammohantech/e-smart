import React from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { Button } from '@esmart/ui/components/Button';
import { Text } from '@esmart/ui/components/Text';
import { useToast } from '@esmart/ui/components/Toast';
import { describeError } from '../../remote/errors';
import { deliverFile } from '../reports/exportFiles';
import { XLSX_MIME, xlsxBytes } from '../reports/reportTable';

/**
 * The column names and the records under them. With `file`, the sample can be downloaded as
 * `{file}.xlsx`, to fill in and import (so the import has to take .xlsx too).
 */
export type ImportSample = { columns: string[]; rows: string[][]; file?: string };

const CELL_WIDTH = 140;

/** The web app hides scrollbars everywhere but here (apps/web/src/hideScrollbars.ts): the sheet is wider than the page. */
const SAMPLE_SHEET_ID = 'import-sample-sheet';

/**
 * What the import file should look like: the column names on its first row and records under them,
 * drawn as a spreadsheet would, scrolling sideways when the columns don't fit.
 */
export function SampleSheet({ sample }: { sample: ImportSample }) {
  const t = useTheme();
  const toast = useToast();
  const { t: tr } = useTranslation(['banking', 'common']);
  const { file } = sample;
  const download = () => {
    if (!file) return;
    deliverFile(`${file}.xlsx`, xlsxBytes(file, { headers: sample.columns, rows: sample.rows }), XLSX_MIME).catch((err: unknown) => toast.show(describeError(err, tr), 'error'));
  };
  const cell = (text: string, i: number, header: boolean) => (
    <View
      key={i}
      style={{
        width: CELL_WIDTH,
        paddingHorizontal: t.spacing.sm,
        paddingVertical: 6,
        borderRightWidth: i < sample.columns.length - 1 ? 0.5 : 0,
        borderRightColor: t.c.line,
        backgroundColor: header ? t.c.card2 : 'transparent',
      }}
    >
      <Text variant="caption" weight={header ? '700' : undefined} tone={header ? undefined : 'muted'} numberOfLines={1}>
        {text}
      </Text>
    </View>
  );
  return (
    <View style={{ gap: t.spacing.xs }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: t.spacing.sm }}>
        <Text variant="caption" tone="muted" weight="600" style={{ flexShrink: 1 }}>
          {tr('banking:importFlow.sampleTitle')}
        </Text>
        {file ? <Button title={tr('banking:importFlow.downloadSample')} icon="file-excel-box" variant="ghost" size="sm" onPress={download} /> : null}
      </View>
      {/* Wider than the screen everywhere: its bar always shows (on Android it stays, rather than fading), so the sideways scroll is seen. */}
      <ScrollView
        nativeID={SAMPLE_SHEET_ID}
        horizontal
        showsHorizontalScrollIndicator
        persistentScrollbar
        nestedScrollEnabled
        style={{ borderWidth: 0.5, borderColor: t.c.line, borderRadius: t.radius.sm }}
      >
        <View>
          <View style={{ flexDirection: 'row', borderBottomWidth: 0.5, borderBottomColor: t.c.line }}>{sample.columns.map((c, i) => cell(c, i, true))}</View>
          {sample.rows.map((row, r) => (
            <View key={r} style={{ flexDirection: 'row', borderTopWidth: r ? 0.5 : 0, borderTopColor: t.c.line }}>
              {sample.columns.map((_, i) => cell(row[i] ?? '', i, false))}
            </View>
          ))}
        </View>
      </ScrollView>
      <Text variant="caption" tone="muted">
        {tr('banking:importFlow.sampleHint')}
      </Text>
    </View>
  );
}
