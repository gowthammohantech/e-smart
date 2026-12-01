import React from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { Card } from '@esmart/ui/components/Card';
import { CompanyLogo } from '@esmart/ui/components/CompanyLogo';
import { Button } from '@esmart/ui/components/Button';
import { Text } from '@esmart/ui/components/Text';
import { useToast } from '@esmart/ui/components/Toast';
import { useActiveCompany, useCurrentUser } from '../../store/selectors';
import { pickLogo } from './pickLogo';
import { useLogoSrc } from '../../remote/logoSrc';

/** A logo or signature picked or removed on the business profile, kept until Save changes sends it. */
export type ImageChange = { kind: 'upload'; uri: string } | { kind: 'remove' } | null;

/**
 * The business logo on the business profile: the current one, with change and remove. A change shows at
 * once but is only a change on this screen: Save changes uploads (or removes) it with the rest of the
 * profile, and leaving without saving keeps the logo as it was.
 */
export function LogoSection({ change, onChange }: { change: ImageChange; onChange: (change: ImageChange) => void }) {
  const t = useTheme();
  const { t: tr } = useTranslation(['settings', 'common']);
  const toast = useToast();
  const company = useActiveCompany();
  const user = useCurrentUser();
  // Shown through the API (as documents show it): the storage link can expire, or a phone may not load it.
  const logoSrc = useLogoSrc(company);

  // The server only lets owners and admins change it.
  if (!company || !(user?.role === 'owner' || user?.role === 'admin')) return null;

  const hasLogo = change?.kind === 'upload' || (!!company.logoUri && change?.kind !== 'remove');
  const shown = change?.kind === 'upload' ? change.uri : change?.kind === 'remove' ? undefined : logoSrc;

  const choose = async () => {
    const picked = await pickLogo();
    if (!picked) return;
    if ('error' in picked) {
      toast.show(tr(picked.error === 'tooLarge' ? 'settings:company.logoTooLarge' : 'settings:company.logoBadType'), 'warning', { icon: 'image-off-outline' });
      return;
    }
    onChange({ kind: 'upload', uri: picked.uri });
  };

  // A logo picked here and not saved is simply dropped; a saved one is removed on save.
  const remove = () => onChange(company.logoUri ? { kind: 'remove' } : null);

  return (
    <Card variant="flat" style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.lg }}>
      <CompanyLogo uri={shown} name={company.name} size={72} />
      <View style={{ flex: 1, gap: t.spacing.sm }}>
        <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
          {tr('settings:company.logoHint')}
        </Text>
        {change ? (
          <Text variant="caption" tone="warn" style={{ lineHeight: 18 }}>
            {tr(change.kind === 'upload' ? 'settings:company.imagePickedUnsaved' : 'settings:company.imageRemovedUnsaved')}
          </Text>
        ) : null}
        <View style={{ flexDirection: 'row', gap: t.spacing.md, flexWrap: 'wrap' }}>
          <Button title={hasLogo ? tr('settings:company.logoChange') : tr('settings:company.logoAdd')} variant="secondary" size="sm" icon="image-plus" onPress={choose} />
          {hasLogo ? <Button title={tr('settings:company.logoRemove')} variant="ghost" size="sm" onPress={remove} /> : null}
          {change ? <Button title={tr('settings:company.imageUndo')} variant="ghost" size="sm" icon="undo" onPress={() => onChange(null)} /> : null}
        </View>
      </View>
    </Card>
  );
}
