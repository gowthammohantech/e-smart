import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Pressable, View } from 'react-native';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { useIsDesktop } from '@esmart/ui/theme/breakpoints';
import { FieldShell } from '@esmart/ui/components/Field';
import { Icon } from '@esmart/ui/components/Icon';
import { Text } from '@esmart/ui/components/Text';
import { useToast } from '@esmart/ui/components/Toast';
import { uploadAttachment } from '../../remote/attachments';
import { describeError } from '../../remote/errors';
import { useAppStore } from '../../store/appStore';
import { CAN_PICK_FILES, pickFile } from '../import/pickFile';

/** What the supplier's bill comes as: a PDF, or a photo of the paper. */
const ACCEPT = ['application/pdf', 'image/jpeg', 'image/png'];

/**
 * The supplier's own bill, kept on the purchase bill: one PDF or photo, uploaded as soon as it is
 * picked (it needs a connection) and linked to the bill when the bill is saved, through its
 * attachment ids. Picking another replaces it. Shown on the bill's page, not in the bills list.
 */
export function BillAttachmentField({ ids, onChange }: { ids: string[]; onChange: (ids: string[]) => void }) {
  const t = useTheme();
  const desktop = useIsDesktop();
  const toast = useToast();
  const { t: tr } = useTranslation(['purchases', 'common']);
  const companyId = useAppStore((s) => s.activeCompanyId);
  const files = useAppStore((s) => s.attachments);
  const [uploading, setUploading] = useState(false);

  if (!CAN_PICK_FILES) return null;

  const attach = async () => {
    const file = await pickFile(ACCEPT);
    if (!file?.uri) return;
    setUploading(true);
    try {
      const attachment = await uploadAttachment({ companyId, uri: file.uri, name: file.name });
      // One file: a new pick takes the place of what was there.
      onChange([attachment.id]);
    } catch (err) {
      toast.show(describeError(err, tr), 'error');
    } finally {
      setUploading(false);
    }
  };

  return (
    <FieldShell label={tr('purchases:billAttachment.label')} hint={ids.length ? undefined : tr('purchases:billAttachment.hint')}>
      <View style={{ gap: t.spacing.sm }}>
        <Pressable
          onPress={() => void attach()}
          disabled={uploading}
          accessibilityRole="button"
          accessibilityLabel={ids.length ? tr('purchases:billAttachment.change') : tr('purchases:billAttachment.attach')}
          style={({ pressed }) => ({
            flexDirection: 'row',
            alignItems: 'center',
            gap: t.spacing.sm,
            backgroundColor: pressed ? t.c.card2 : desktop ? t.c.paper : t.c.card2,
            borderRadius: t.radius.md,
            borderWidth: 1,
            borderStyle: 'dashed',
            borderColor: t.c.inputBorder,
            paddingHorizontal: t.spacing.md,
            minHeight: t.script === 'tamil' ? (desktop ? 46 : 52) : desktop ? 40 : 48,
          })}
        >
          {uploading ? <ActivityIndicator size="small" color={t.c.primary} /> : <Icon name={ids.length ? 'swap-horizontal' : 'paperclip'} size={18} color={t.c.primary} />}
          <Text variant="small" weight="600" tone="primary" numberOfLines={1} style={{ flex: 1 }}>
            {uploading ? tr('purchases:billAttachment.uploading') : ids.length ? tr('purchases:billAttachment.change') : tr('purchases:billAttachment.attach')}
          </Text>
        </Pressable>
        {ids.map((id, i) => (
          <View key={id} style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.sm }}>
            <Icon name="file-document-outline" size={16} color={t.c.muted} />
            <Text variant="small" numberOfLines={1} style={{ flex: 1 }}>
              {files.find((a) => a.id === id)?.name ?? tr('purchases:expense.attachmentLabel', { index: i + 1 })}
            </Text>
            <Pressable
              onPress={() => onChange(ids.filter((x) => x !== id))}
              accessibilityRole="button"
              accessibilityLabel={tr('purchases:billAttachment.remove')}
              hitSlop={8}
            >
              <Icon name="close" size={16} color={t.c.muted} />
            </Pressable>
          </View>
        ))}
      </View>
    </FieldShell>
  );
}
