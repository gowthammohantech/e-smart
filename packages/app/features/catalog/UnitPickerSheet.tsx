import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SelectSheet } from '@esmart/ui/components/pickers/SelectSheet';
import { UNITS, UNIT_QUANTITY_TYPES } from '@esmart/core/data/masters';
import type { UnitQuantityType } from '@esmart/core/types';

type Tab = 'all' | UnitQuantityType;

/**
 * Picks a unit from GST's unit list, for an item or a document line: tabs by what the unit measures
 * (All · Measure · Weight · Volume · Length · Area), each unit with its code beside it, and the one
 * picked ticked at its start. Others (OTH) is under All only.
 */
export function UnitPickerSheet({ visible, onClose, title, value, onSelect }: { visible: boolean; onClose: () => void; title: string; value: string; onSelect: (code: string) => void }) {
  const { t: tr } = useTranslation(['inventory']);
  const [tab, setTab] = useState<Tab>('all');
  // Each opening starts on All, so the unit already picked is in the list (set while rendering, not in an effect).
  const [wasVisible, setWasVisible] = useState(visible);
  if (visible !== wasVisible) {
    setWasVisible(visible);
    if (visible) setTab('all');
  }
  const units = tab === 'all' ? UNITS : UNITS.filter((u) => u.quantityType === tab);
  return (
    <SelectSheet
      visible={visible}
      onClose={onClose}
      title={title}
      tabs={(['all', ...UNIT_QUANTITY_TYPES] as Tab[]).map((key) => ({ key, label: tr(`inventory:form.unitType.${key}`) }))}
      tab={tab}
      onTabChange={(key) => setTab(key as Tab)}
      options={units.map((u) => ({ value: u.code, label: u.name, trailing: u.code, keywords: u.code }))}
      value={value}
      onSelect={onSelect}
      tickStart
    />
  );
}
