import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';
import { Image } from 'expo-image';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { useIsDesktop } from '@esmart/ui/theme/breakpoints';
import { Card } from '@esmart/ui/components/Card';
import { Button } from '@esmart/ui/components/Button';
import { Icon } from '@esmart/ui/components/Icon';
import { Sheet } from '@esmart/ui/components/Sheet';
import { Text } from '@esmart/ui/components/Text';
import { useToast } from '@esmart/ui/components/Toast';
import { useSignatureSrc } from '../../remote/logoSrc';
import { useActiveCompany, useCurrentUser } from '../../store/selectors';
import { pickLogo } from './pickLogo';
import type { ImageChange } from './LogoSection';

/** Black on white whatever the theme: the page it prints on. */
const PAPER = '#FFFFFF';
const INK_MUTED = '#667085';

/**
 * The authorised signatory's signature on the business profile: shown on white, as it prints, with add,
 * change and remove. A picked image is shown as it will print, under "For <business>", before it is taken;
 * tapping the thumbnail shows it full size. A change is only a change on this screen until Save changes
 * uploads (or removes) it with the rest of the profile. Owners and admins only, as the server allows.
 */
export function SignatureSection({ change, onChange }: { change: ImageChange; onChange: (change: ImageChange) => void }) {
  const t = useTheme();
  const desktop = useIsDesktop();
  const { t: tr } = useTranslation(['settings', 'sales', 'common']);
  const toast = useToast();
  const company = useActiveCompany();
  const user = useCurrentUser();
  // Picked and waiting to be confirmed in the preview.
  const [pending, setPending] = useState<string | null>(null);
  const [viewing, setViewing] = useState(false);
  // Shown through the API: the storage link can expire, or a phone may not load it.
  const fetchedSrc = useSignatureSrc(company);
  if (!company || !(user?.role === 'owner' || user?.role === 'admin')) return null;

  const hasSignature = change?.kind === 'upload' || (!!company.signatureUri && change?.kind !== 'remove');
  const signatureSrc = change?.kind === 'upload' ? change.uri : fetchedSrc;

  const choose = async () => {
    const picked = await pickLogo();
    if (!picked) return;
    if ('error' in picked) {
      toast.show(tr(picked.error === 'tooLarge' ? 'settings:company.logoTooLarge' : 'settings:company.logoBadType'), 'warning', { icon: 'image-off-outline' });
      return;
    }
    setPending(picked.uri);
  };

  const confirm = () => {
    if (!pending) return;
    onChange({ kind: 'upload', uri: pending });
    setPending(null);
  };

  // A signature picked here and not saved is simply dropped; a saved one is removed on save.
  const remove = () => onChange(company.signatureUri ? { kind: 'remove' } : null);

  return (
    <Card variant="flat" style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.lg }}>
      {/* On white, as it prints on the page. */}
      <Pressable
        onPress={() => setViewing(true)}
        disabled={!hasSignature}
        accessibilityRole="button"
        accessibilityLabel={tr('settings:company.signatureView')}
        style={{
          width: 120,
          height: 60,
          borderRadius: t.radius.md,
          borderWidth: 1,
          borderColor: t.c.line,
          backgroundColor: PAPER,
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'hidden',
        }}
      >
        {hasSignature ? (
          <Image source={{ uri: signatureSrc }} style={{ width: 112, height: 52 }} contentFit="contain" accessibilityLabel={tr('settings:company.signature')} />
        ) : (
          <Icon name="signature" size={22} color="#98A2B3" />
        )}
      </Pressable>
      <View style={{ flex: 1, gap: t.spacing.sm }}>
        <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
          {tr('settings:company.signatureHint')}
        </Text>
        {change ? (
          <Text variant="caption" tone="warn" style={{ lineHeight: 18 }}>
            {tr(change.kind === 'upload' ? 'settings:company.imagePickedUnsaved' : 'settings:company.imageRemovedUnsaved')}
          </Text>
        ) : null}
        <View style={{ flexDirection: 'row', gap: t.spacing.md, flexWrap: 'wrap' }}>
          <Button
            title={hasSignature ? tr('settings:company.signatureChange') : tr('settings:company.signatureAdd')}
            variant="secondary"
            size="sm"
            icon="signature"
            onPress={choose}
          />
          {hasSignature ? <Button title={tr('settings:company.signatureRemove')} variant="ghost" size="sm" onPress={remove} /> : null}
          {change ? <Button title={tr('settings:company.imageUndo')} variant="ghost" size="sm" icon="undo" onPress={() => onChange(null)} /> : null}
        </View>
      </View>

      <Sheet
        visible={!!pending}
        onClose={() => setPending(null)}
        title={tr('settings:company.signaturePreviewTitle')}
        subtitle={tr('settings:company.signaturePreviewHint')}
        footer={
          <View style={{ flexDirection: 'row', gap: t.spacing.md }}>
            <Button title={tr('common:component.cancel')} variant="secondary" onPress={() => setPending(null)} style={desktop ? undefined : { flex: 1 }} />
            <Button title={tr('settings:company.signatureConfirm')} icon="check" onPress={confirm} style={desktop ? undefined : { flex: 1 }} />
          </View>
        }
      >
        {pending ? <InvoiceFooter uri={pending} company={company.name} /> : null}
      </Sheet>
      <Sheet visible={viewing} onClose={() => setViewing(false)} title={tr('settings:company.signature')}>
        {hasSignature ? (
          <View style={{ backgroundColor: PAPER, borderRadius: t.radius.md, borderWidth: 1, borderColor: t.c.line, padding: t.spacing.lg, marginBottom: t.spacing.lg }}>
            <Image source={{ uri: signatureSrc }} style={{ width: '100%', aspectRatio: 2 }} contentFit="contain" accessibilityLabel={tr('settings:company.signature')} />
          </View>
        ) : null}
      </Sheet>
    </Card>
  );
}

/** The foot of a printed document, as documentHtml draws it: "For <business>", the signature, the signatory's line. */
function InvoiceFooter({ uri, company }: { uri: string; company: string }) {
  const t = useTheme();
  const { t: tr } = useTranslation(['settings', 'sales']);
  return (
    <View style={{ backgroundColor: PAPER, borderRadius: t.radius.md, borderWidth: 1, borderColor: t.c.line, padding: t.spacing.xl, marginBottom: t.spacing.lg, alignItems: 'flex-end' }}>
      <View style={{ width: '70%', maxWidth: 320, alignItems: 'center', gap: t.spacing.sm }}>
        <Text variant="small" style={{ color: INK_MUTED }} numberOfLines={2} center>
          {tr('settings:company.signatureFor', { name: company })}
        </Text>
        <Image source={{ uri }} style={{ width: '100%', aspectRatio: 2.5 }} contentFit="contain" accessibilityLabel={tr('settings:company.signature')} />
        <View style={{ alignSelf: 'stretch', borderTopWidth: 1, borderTopColor: '#D0D5DD', paddingTop: t.spacing.xs }}>
          <Text variant="small" style={{ color: INK_MUTED }} center>
            {tr('sales:pdf.authorisedSignatory')}
          </Text>
        </View>
      </View>
    </View>
  );
}
