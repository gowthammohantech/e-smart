import React from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { Card } from '@esmart/ui/components/Card';
import { ListRow } from '@esmart/ui/components/ListRow';
import { Text } from '@esmart/ui/components/Text';
import { SHOW_SCROLLBAR, useIsDesktop } from '@esmart/ui/theme/breakpoints';
import { BOOKS_LINKS } from '../../../navigation/hubs';
import { appHref } from '../../../navigation/menu';

/** The books: the general ledger the app keeps from everything recorded, and the statements from it. */
export default function BooksHub() {
  const t = useTheme();
  const desktop = useIsDesktop();
  const router = useRouter();
  const { t: tr } = useTranslation(['books']);
  return (
    <View style={{ flex: 1 }}>
      <Stack.Screen options={{ title: tr('books:hub.title') }} />
      <ScrollView contentContainerStyle={[{ padding: t.spacing.lg, gap: t.spacing.md }, desktop && { maxWidth: 720, width: '100%' }]} showsVerticalScrollIndicator={SHOW_SCROLLBAR}>
        <Text variant="small" tone="muted">
          {tr('books:hub.subtitle')}
        </Text>
        <Card padded={false}>
          {BOOKS_LINKS.map((l, i) => (
            <ListRow
              key={l.key}
              title={tr(`books:hub.${l.key}`)}
              subtitle={tr(`books:hub.${l.key}Hint`)}
              icon={l.icon}
              chevron
              divider={i < BOOKS_LINKS.length - 1}
              onPress={() => router.push(appHref(l.route) as never)}
            />
          ))}
        </Card>
      </ScrollView>
    </View>
  );
}
