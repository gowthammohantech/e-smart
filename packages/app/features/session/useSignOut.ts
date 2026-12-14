import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useRouter } from 'expo-router';
import { useToast } from '@esmart/ui/components/Toast';
import { useAppStore } from '../../store/appStore';

/** Ends the session and returns to the start of the sign-in flow. */
export function useSignOut() {
  const router = useRouter();
  const { t: tr } = useTranslation(['common']);
  const toast = useToast();
  const signOut = useAppStore((s) => s.signOut);
  return useCallback(() => {
    const { session, users } = useAppStore.getState();
    const email = users.find((u) => u.id === session.userId)?.email;
    // Also forgets the setup draft and this person's device settings (session.ts clearLocal).
    signOut();
    router.replace('/(auth)/welcome');
    toast.show(tr('common:toast.signedOut'), 'info', { icon: 'logout', detail: email });
  }, [router, signOut, toast, tr]);
}
