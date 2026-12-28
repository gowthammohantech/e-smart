import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { Text } from '@esmart/ui/components/Text';
import { Card } from '@esmart/ui/components/Card';
import { Button } from '@esmart/ui/components/Button';
import { Icon } from '@esmart/ui/components/Icon';
import { useToast } from '@esmart/ui/components/Toast';
import { formatQty } from '@esmart/core/lib/format';
import { formatDate, today } from '@esmart/core/lib/date';
import { receiveStockTransfer, useTransfersInTransit } from '../../remote/queries';
import { describeError } from '../../remote/errors';
import { useBranches, useCurrentUser, useHasModule, useWarehouses } from '../../store/selectors';

/**
 * Stock sent from one branch to another waits in TRANSIT until the receiving branch confirms it arrived
 * (WH-06). Lists what is on the way, with Receive for whoever works at the receiving branch.
 */
export function InTransit() {
  const t = useTheme();
  const { t: tr } = useTranslation(['inventory', 'common']);
  const toast = useToast();
  const on = useHasModule('inventory');
  const branches = useBranches();
  const warehouses = useWarehouses();
  const user = useCurrentUser();
  const { data: rows = [] } = useTransfersInTransit(on && branches.length > 1);
  const [busy, setBusy] = useState<string | null>(null);

  if (!rows.length) return null;
  const branchName = (id: string) => branches.find((b) => b.id === id)?.name ?? '—';
  const codeOf = (id: string) => warehouses.find((w) => w.id === id)?.code;
  const canReceive = (branchId: string) => !user?.branchIds?.length || user.branchIds.includes(branchId);

  const receive = async (id: string) => {
    setBusy(id);
    try {
      await receiveStockTransfer(id, today());
      toast.show(tr('inventory:transfer.received'), 'success', { icon: 'truck-check-outline' });
    } catch (err) {
      toast.show(describeError(err, tr), 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card style={{ gap: t.spacing.md }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.sm }}>
        <Icon name="truck-fast-outline" size={18} color={t.c.primary} />
        <Text variant="title">{tr('inventory:transfer.inTransitTitle', { n: rows.length })}</Text>
      </View>
      <Text variant="caption" tone="muted">
        {tr('inventory:transfer.inTransitHint')}
      </Text>
      {rows.map((r) => {
        const to = codeOf(r.toWarehouseId);
        return (
          <View key={r.id} style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.md, paddingTop: t.spacing.sm, borderTopWidth: 1, borderTopColor: t.c.line }}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text variant="body" weight="600" numberOfLines={1}>
                {r.itemName ?? '—'} · {formatQty(r.quantity)}
              </Text>
              <Text variant="caption" tone="muted" numberOfLines={2}>
                {tr('inventory:transfer.inTransitRoute', { from: branchName(r.fromBranchId), to: to ? `${branchName(r.toBranchId)} (${to})` : branchName(r.toBranchId), date: formatDate(r.sentDate) })}
              </Text>
            </View>
            {canReceive(r.toBranchId) ? (
              <Button title={tr('inventory:transfer.receive')} size="sm" variant="secondary" loading={busy === r.id} disabled={!!busy} onPress={() => void receive(r.id)} />
            ) : null}
          </View>
        );
      })}
    </Card>
  );
}
