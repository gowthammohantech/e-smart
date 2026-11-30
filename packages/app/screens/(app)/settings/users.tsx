import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Stack, useRouter } from 'expo-router';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { Text } from '@esmart/ui/components/Text';
import { Card } from '@esmart/ui/components/Card';
import { Badge } from '@esmart/ui/components/Badge';
import { Button } from '@esmart/ui/components/Button';
import { PrimaryActionBar } from '@esmart/ui/components/ActionBar';
import { Avatar } from '@esmart/ui/components/Avatar';
import { ListRow } from '@esmart/ui/components/ListRow';
import { Cell, DataTable } from '@esmart/ui/components/DataTable';
import { FieldGrid } from '@esmart/ui/components/Layout';
import { Sheet } from '@esmart/ui/components/Sheet';
import { PickerField, TextField } from '@esmart/ui/components/Field';
import { SelectSheet } from '@esmart/ui/components/pickers/SelectSheet';
import { ConfirmDialog } from '@esmart/ui/components/ConfirmDialog';
import { useToast } from '@esmart/ui/components/Toast';
import { User, UserRole } from '@esmart/core/types';
import { nextUserPlan, planInfo, userLimit } from '@esmart/core/domain/plan';
import { useAppStore } from '../../../store/appStore';
import { useActiveCompany, useCurrentUser, useListsReady } from '../../../store/selectors';
import { CardRowsSkeleton } from '../../../components/ScreenSkeleton';
import { remoteUsers } from '../../../remote';
import { describeError } from '../../../remote/errors';
import { Errors, hasErrors, required, shownError, validEmail } from '@esmart/core/lib/validators';
import { formatRelative } from '@esmart/core/lib/date';
import { uid } from '@esmart/core/lib/id';
import { SHOW_SCROLLBAR, useIsDesktop } from '@esmart/ui/theme/breakpoints';
import { useSaveShortcut } from '../../../components/useSaveShortcut';
import { useDirty } from '../../../components/useDirty';
import { useServerSave } from '../../../components/useServerSave';
import { ApiError } from '@esmart/api-client';
import { useSavedErrors } from '../../../components/useSavedErrors';

/** The server lets an invitation go out again a minute after the last one. */
const RESEND_AFTER_MS = 60_000;
/** When each invitation was last sent from this device, so Resend waits out that minute. */
const lastSent = new Map<string, number>();

const ROLE_KEYS = [
  { value: 'owner', label: 'auth:invite.roles.owner', description: 'settings:users.roleHint.owner' },
  { value: 'admin', label: 'auth:invite.roles.admin', description: 'settings:users.roleHint.admin' },
  { value: 'accountant', label: 'auth:invite.roles.accountant', description: 'settings:users.roleHint.accountant' },
  { value: 'sales', label: 'auth:invite.roles.sales', description: 'settings:users.roleHint.sales' },
  { value: 'viewer', label: 'auth:invite.roles.viewer', description: 'settings:users.roleHint.viewer' },
] as const satisfies readonly { value: UserRole; label: string; description: string }[];

export default function UserSettings() {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const desktop = useIsDesktop();
  const { t: tr } = useTranslation(['nav', 'settings', 'auth', 'common']);
  const toast = useToast();
  const ROLES = ROLE_KEYS.map((r) => ({ value: r.value as UserRole, label: tr(r.label), description: tr(r.description) }));
  const router = useRouter();

  const company = useActiveCompany();
  const currentUser = useCurrentUser();
  // Select the raw array and narrow with useMemo — filtering inside the
  // selector returns a fresh array each render and loops forever.
  const allUsers = useAppStore((s) => s.users);
  const users = useMemo(
    () => allUsers.filter((u) => u.companyIds.includes(company.id)),
    [allUsers, company.id],
  );
  // Until the team has loaded the list holds only you, which would undercount the seats used.
  const ready = useListsReady();
  const saveUser = useAppStore((s) => s.saveUser);
  const removeUser = useAppStore((s) => s.removeUser);

  const [editing, setEditing] = useState<User | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<User | null>(null);
  const [limitOpen, setLimitOpen] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<UserRole>('sales');
  const [roleOpen, setRoleOpen] = useState(false);
  // Errors from the last save, each gone as soon as its field is changed.
  const [errors, setErrors] = useSavedErrors<'name' | 'email'>({ name, email });
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  // A pending invitation holds its seat, as it does on the server.
  const limit = userLimit(company.plan);
  // On Free the owner is the only user, with nothing to change: their row doesn't open.
  const opens = (u: { role: string }) => !(company.plan === 'free' && u.role === 'owner');
  const seatsUsed = users.filter((u) => u.status !== 'disabled').length;
  const atLimit = limit !== null && seatsUsed >= limit;

  const open = (u?: User) => {
    if (!u && atLimit) {
      setLimitOpen(true);
      return;
    }
    setEditing(u ?? ({ id: '', accountId: '', name: '', email: '', role: 'sales', companyIds: [company.id], branchIds: [], avatarColor: '#007AFF', status: 'invited' } as User));
    setName(u?.name ?? '');
    setEmail(u?.email ?? '');
    setRole(u?.role ?? 'sales');
    setErrors({});
    setServerError(null);
  };

  // Someone from another account: managed by removing and inviting again, not edited here.
  const isGuest = !!editing?.id && !!editing.accountId && editing.accountId !== currentUser.accountId;

  const { run: serverSave } = useServerSave();
  /** The clock the resend countdown reads, moved on each second while it runs. */
  const [now, setNow] = useState(() => Date.now());

  // The email is checked as typed: red at once if it is wrong, and the invite waits until it is right.
  const liveEmail = editing?.id ? undefined : validEmail(email);

  // A member is saved only once their name or role has changed; a new invitation is checked on Save.
  const changed = useDirty([name, role], editing);
  const canSave = !editing?.id || changed;

  const save = async () => {
    if (!canSave) return;
    const next: Errors<'name' | 'email'> = { name: required(name, tr('settings:users.name')), email: required(email, tr('settings:users.email')) ?? validEmail(email) };
    setErrors(next);
    if (hasErrors(next) || !editing) return;

    if (editing.id) {
      setBusy(true);
      const res = await serverSave(() => saveUser({ ...editing, name: name.trim(), role }), tr('settings:users.updated'), {
        icon: 'account-check-outline',
        detail: name.trim(),
      });
      setBusy(false);
      if (res) setEditing(null);
      return;
    }

    // A new invitation goes to the server now, so its answer (plan limit, address in use,
    // email not sent) is shown here rather than a row that appears and then disappears.
    setBusy(true);
    setServerError(null);
    remoteUsers
      .inviteUser({ name, email, role, companyIds: [company.id] })
      .then((created) => {
        if (created.id) lastSent.set(created.id, Date.now());
        toast.show(tr('settings:users.inviteSent'), 'success', { icon: 'email-fast-outline', detail: email.trim().toLowerCase() });
        setEditing(null);
      })
      .catch((err: unknown) => setServerError(describeError(err, tr)))
      .finally(() => setBusy(false));
  };

  const resend = () => {
    if (!editing?.id) return;
    setBusy(true);
    setServerError(null);
    remoteUsers
      .resendInvite(editing.id)
      .then(() => {
        lastSent.set(editing.id, Date.now());
        toast.show(tr('settings:users.inviteResent'), 'success', { icon: 'email-sync-outline', detail: editing.email });
        setEditing(null);
      })
      // "Wait a minute" from the server says more than the sign-in screens' "too many attempts".
      .catch((err: unknown) => setServerError(err instanceof ApiError && err.code === 'RATE_LIMITED' && err.message ? err.message : describeError(err, tr)))
      .finally(() => setBusy(false));
  };
  const resendWait = editing?.id ? Math.max(0, (lastSent.get(editing.id) ?? 0) + RESEND_AFTER_MS - now) : 0;
  // While a member's sheet is open the clock runs, so the button counts down the minute.
  useEffect(() => {
    if (!editing?.id) return;
    const update = () => setNow(Date.now());
    const first = setTimeout(update, 0);
    const timer = setInterval(update, 1000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [editing?.id]);

  // Ctrl+S (⌘+S) does what Save does, while the form is open.
  useSaveShortcut(save, !!editing && !busy && !isGuest && canSave);

  return (
    <View style={{ flex: 1 }}>
      <Stack.Screen options={{ title: tr('nav:title.usersAndRoles') }} />

      {/* The invite button sits in the page header on a desktop, so no room is kept for a bottom bar. */}
      <ScrollView contentContainerStyle={{ padding: t.spacing.lg, paddingBottom: desktop ? t.spacing.xxl : 120 + insets.bottom }} showsVerticalScrollIndicator={SHOW_SCROLLBAR}>
        {desktop ? (
          // A desktop lists the team as a table: email, role, invite state and when last seen.
          <DataTable
            scroll={false}
            loading={!ready}
            rows={ready ? users : []}
            rowKey={(u) => u.id}
            rowLabel={(u) => u.name}
            onRowPress={open}
            canPress={opens}
            columns={[
              {
                key: 'name',
                header: tr('settings:users.name'),
                flex: 2,
                sortValue: (u) => u.name,
                render: (u) => (
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.sm, alignSelf: 'stretch', minWidth: 0 }}>
                    <Avatar name={u.name} size={28} color={u.avatarColor} />
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Cell weight="600">{u.name}</Cell>
                    </View>
                  </View>
                ),
              },
              { key: 'email', header: tr('settings:users.email'), flex: 2, sortValue: (u) => u.email, render: (u) => <Cell tone="muted">{u.email}</Cell> },
              { key: 'role', header: tr('settings:users.role'), width: 140, sortValue: (u) => u.role, render: (u) => <Badge label={ROLES.find((r) => r.value === u.role)?.label ?? u.role} tone={u.role === 'owner' ? 'info' : 'neutral'} size="sm" /> },
              { key: 'status', header: tr('common:table.status'), width: 120, render: (u) => (u.status === 'invited' ? <Badge label={tr('settings:users.invited')} tone="warning" size="sm" /> : null) },
              {
                key: 'lastActive',
                header: tr('settings:users.lastActiveHeading'),
                width: 170,
                secondary: true,
                sortValue: (u) => u.lastActiveAt ?? '',
                render: (u) => <Cell tone="muted">{u.lastActiveAt ? formatRelative(u.lastActiveAt.slice(0, 10)) : u.status === 'invited' ? tr('settings:users.invitePending') : '—'}</Cell>,
              },
            ]}
          />
        ) : (
          <Card padded={false}>
            {!ready ? <CardRowsSkeleton kind="list" rows={3} /> : users.map((u, i) => (
              <ListRow
                key={u.id}
                title={u.name}
                subtitle={u.email}
                meta={u.lastActiveAt ? tr('settings:users.lastActive', { when: formatRelative(u.lastActiveAt.slice(0, 10)) }) : u.status === 'invited' ? tr('settings:users.invitePending') : undefined}
                left={<Avatar name={u.name} size={40} color={u.avatarColor} />}
                divider={i < users.length - 1}
                right={
                  <View style={{ alignItems: 'flex-end', gap: 4 }}>
                    <Badge label={ROLES.find((r) => r.value === u.role)?.label ?? u.role} tone={u.role === 'owner' ? 'info' : 'neutral'} size="sm" />
                    {u.status === 'invited' ? <Badge label={tr('settings:users.invited')} tone="warning" size="sm" /> : null}
                  </View>
                }
                onPress={opens(u) ? () => open(u) : undefined}
                chevron={opens(u)}
              />
            ))}
          </Card>
        )}

        <Text variant="caption" tone="muted" weight="600" style={{ textTransform: 'uppercase', letterSpacing: 0.6, marginTop: t.spacing.xl, marginBottom: t.spacing.sm }}>{tr('settings:users.rolesHeading')}</Text>
        {/* On a desktop the roles sit side by side, a few to a row, rather than one long column. */}
        <Card style={{ gap: t.spacing.md }}>
          <FieldGrid
            // Sales and Viewer stay under Owner and Admin, not spread across the row.
            fillLastRow={false}
            items={ROLES.map((r) => (
              <View key={r.value} style={{ gap: 3 }}>
                <Text variant="small" weight="600">
                  {r.label}
                </Text>
                <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
                  {r.description}
                </Text>
              </View>
            ))}
          />
        </Card>
      </ScrollView>

      {/* Waits for the team, so the seat limit is checked against everyone. */}
      <PrimaryActionBar title={tr('settings:users.invite')} icon="account-plus-outline" onPress={() => (ready ? open() : undefined)} loading={!ready} />

      <Sheet
        visible={!!editing}
        onClose={() => setEditing(null)}
        desktopAs="drawer"
        title={editing?.id ? tr('settings:users.editTitle') : tr('settings:users.invite')}
        footer={
          // On a desktop the buttons keep their own width, Remove pushed to the far left.
          <View style={[{ flexDirection: 'row', gap: t.spacing.md }, desktop ? { flex: 1, justifyContent: 'flex-end' } : null]}>
            {/* Remove stays on the left, apart from Save, as every settings sheet has it. */}
            {editing?.id && editing.role !== 'owner' ? (
              <Button
                title={tr('settings:users.remove')}
                variant="danger"
                icon="delete-outline"
                style={desktop ? { marginRight: 'auto' } : { flex: 1, marginRight: t.spacing.md }}
                onPress={() => {
                  const u = editing;
                  setEditing(null);
                  setConfirmRemove(u);
                }}
              />
            ) : null}
            {editing?.id && editing.status === 'invited' ? (
              <Button
                title={resendWait ? tr('settings:users.resendIn', { seconds: Math.ceil(resendWait / 1000) }) : tr('settings:users.resend')}
                variant="secondary"
                loading={busy}
                disabled={resendWait > 0}
                onPress={resend}
                style={desktop ? undefined : { flex: 2 }}
              />
            ) : null}
            {isGuest ? null : <Button shortcut="S" title={editing?.id ? tr('common:action.save') : tr('settings:users.sendInvite')} onPress={save} loading={busy} disabled={!!liveEmail || !canSave} style={desktop ? undefined : { flex: 2 }} />}
          </View>
        }
      >
        <View style={{ padding: t.spacing.lg, gap: t.spacing.lg }}>
          <TextField label={tr('settings:users.name')} value={name} onChangeText={setName} icon="account-outline" error={errors.name} required />
          <TextField
            label={tr('settings:users.email')}
            value={email}
            onChangeText={setEmail}
            keyboardType="email-address"
            autoCapitalize="none"
            icon="email-outline"
            error={shownError(email, liveEmail, errors.email)}
            required
            editable={!editing?.id}
          />
          <PickerField
            label={tr('settings:users.role')}
            value={ROLES.find((r) => r.value === role)?.label}
            onPress={() => setRoleOpen(true)}
            icon="shield-account-outline"
            hint={ROLES.find((r) => r.value === role)?.description}
          />
          {isGuest ? (
            <Text variant="small" tone="muted">
              {tr('settings:users.guestNote')}
            </Text>
          ) : null}
          {serverError ? (
            <Text variant="small" tone="bad">
              {serverError}
            </Text>
          ) : null}
        </View>
      </Sheet>

      <SelectSheet
        visible={roleOpen}
        onClose={() => setRoleOpen(false)}
        title={tr('settings:users.role')}
        options={ROLES.map((r) => ({ value: r.value, label: r.label, description: r.description }))}
        value={role}
        onSelect={(v) => setRole(v as UserRole)}
        searchable={false}
      />

      <ConfirmDialog
        visible={limitOpen}
        title={tr('settings:users.limitTitle')}
        message={tr('settings:users.limitMessage', { plan: planInfo(company.plan).name, count: limit ?? 0, next: nextUserPlan(company.plan) ? planInfo(nextUserPlan(company.plan)!).name : '' })}
        confirmLabel={tr('settings:users.seePlans')}
        onCancel={() => setLimitOpen(false)}
        onConfirm={() => {
          setLimitOpen(false);
          router.push('/(app)/settings/plan');
        }}
      />

      <ConfirmDialog
        visible={!!confirmRemove}
        title={tr('settings:users.removeTitle', { name: confirmRemove?.name })}
        message={tr('settings:users.removeMessage')}
        confirmLabel={tr('settings:users.remove')}
        destructive
        onCancel={() => setConfirmRemove(null)}
        onConfirm={() => {
          const u = confirmRemove;
          setConfirmRemove(null);
          // "Removed" only once the server has done it.
          if (u) void serverSave(() => removeUser(u.id), tr('settings:users.removed'), { icon: 'account-remove-outline', detail: u.name });
        }}
      />
    </View>
  );
}
