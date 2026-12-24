import React, { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { KeyboardAvoidingView, Platform, ScrollView, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { FormContainer } from '@esmart/ui/components/Layout';
import { Button } from '@esmart/ui/components/Button';
import { FormActions } from '@esmart/ui/components/ActionBar';
import { AmountField, FieldShell, focusFirstInvalid, PickerField, Segmented, SwitchField, TextField } from '@esmart/ui/components/Field';
import { SelectSheet } from '@esmart/ui/components/pickers/SelectSheet';
import { useServerSave } from '../../components/useServerSave';
import { useSaveShortcut } from '../../components/useSaveShortcut';
import { useDirty } from '../../components/useDirty';
import { useEnterToSave } from '../../components/useEnterToSave';
import { Item, ItemType } from '@esmart/core/types';
import { unitLabel, unitsFor } from '@esmart/core/data/masters';
import { fromMajor, toMajor, zero } from '@esmart/core/lib/money';
import { formatPercent } from '@esmart/core/lib/format';
import { uid } from '@esmart/core/lib/id';
import { formatDate, nowISO, today } from '@esmart/core/lib/date';
import { DateField } from '@esmart/ui/components/pickers/DateField';
import { Errors, hasErrors, hsnMandatory, required, shownError, validHsn } from '@esmart/core/lib/validators';
import { useAppStore } from '../../store/appStore';
import type { HsnMatch } from '../../remote/reference';
import { HsnSearchSheet } from './HsnSearchSheet';
import { useActiveCompany, useBaseCurrency, useBrands, useHasModule, useItemCategories, useItems, useTaxCategories } from '../../store/selectors';
import { SHOW_SCROLLBAR } from '@esmart/ui/theme/breakpoints';
import { useGoBack } from '../../navigation/useGoBack';
import { FROM_DOCUMENT, handBack } from '../../navigation/handBack';
import { GstTreatmentFields, gstSummary, useGstRateSync } from './GstTreatmentFields';
import { FoldRow } from '../documents/FoldRow';
import { CustomFieldsSection, customFieldErrors, useCustomFields } from '../customFields/CustomFieldsSection';
import type { CustomValues } from '@esmart/core/domain/customFields';
import { taxChoice } from '../settings/taxChoice';
import { useSavedErrors } from '../../components/useSavedErrors';

export function ItemForm({ item }: { item?: Item }) {
  // The page can stay mounted across a business switch; the tax default copied into state must start again.
  const companyId = useAppStore((s) => s.activeCompanyId);
  return <ItemFormFields key={companyId} item={item} />;
}

function ItemFormFields({ item }: { item?: Item }) {
  const t = useTheme();
  const { t: tr } = useTranslation(['inventory', 'common', 'settings']);
  const router = useRouter();
  const goBack = useGoBack();
  const { run: serverSave, saving, blocked } = useServerSave();

  const baseCurrency = useBaseCurrency();
  const taxCategories = useTaxCategories();
  const itemCategories = useItemCategories();
  const brands = useBrands();
  const existing = useItems();
  // Read live, so a business that registers for GST gets the rule on its next edit.
  const taxRegistration = useActiveCompany()?.taxRegistration;
  const hsnRequired = hsnMandatory(taxRegistration);
  const gstRegistered = taxRegistration?.regime === 'GST' && !!taxRegistration.registered;
  const saveItem = useAppStore((s) => s.saveItem);
  const activeCompanyId = useAppStore((s) => s.activeCompanyId);
  // Without the stock module a new item starts untracked; an existing item keeps its setting.
  const hasInventory = useHasModule('inventory');
  // SKU, barcode, category and brand are retail fields a business can switch off; the server still gives a SKU.
  const hasPos = useHasModule('pos');

  // A new one starts as goods or a service from ?type= (Items & services passes its open tab).
  const params = useLocalSearchParams<{ type?: string; from?: string }>();
  const startType: ItemType = item?.type ?? (params.type === 'service' ? 'service' : 'goods');
  const [type, setType] = useState<ItemType>(startType);
  const [name, setName] = useState(item?.name ?? '');
  const [sku, setSku] = useState(item?.sku ?? '');
  const [description, setDescription] = useState(item?.description ?? '');
  const [unit, setUnit] = useState(item?.unit ?? (startType === 'service' ? 'NOS' : 'PCS'));
  const [salePrice, setSalePrice] = useState(item && item.salePrice.minor !== 0 ? String(toMajor(item.salePrice)) : '');
  const [purchasePrice, setPurchasePrice] = useState(item && item.purchasePrice.minor !== 0 ? String(toMajor(item.purchasePrice)) : '');
  const [taxCategoryId, setTaxCategoryId] = useState(item?.taxCategoryId ?? taxCategories.find((c) => c.rate === 18)?.id ?? taxCategories[0]?.id ?? '');
  const [hsnCode, setHsnCode] = useState(item?.hsnCode ?? '');
  // The code is checked as typed (4, 6 or 8 digits): red at once if wrong, and Save waits until it is right.
  const liveHsn = validHsn(hsnCode, { required: false });
  const [gst, setGst] = useState(item?.gst);
  const [barcode, setBarcode] = useState(item?.barcode ?? '');
  const [trackInventory, setTrackInventory] = useState(item?.trackInventory ?? (startType === 'goods' && hasInventory));
  // The stock tracking and unit a product had, kept while the form shows it as a service so switching back restores them.
  const goodsChoices = useRef<{ trackInventory: boolean; unit: string }>({ trackInventory: startType === 'goods' ? trackInventory : hasInventory, unit: startType === 'goods' ? unit : 'PCS' });
  const [openingStock, setOpeningStock] = useState(item ? String(item.openingStock) : '');
  const [openingStockDate, setOpeningStockDate] = useState(item?.openingStockDate ?? today());
  const [reorderLevel, setReorderLevel] = useState(item ? String(item.reorderLevel) : '');
  const [active, setActive] = useState((item?.status ?? 'active') === 'active');
  const [categoryId, setCategoryId] = useState(item?.categoryId ?? '');
  const [brandId, setBrandId] = useState(item?.brandId ?? '');
  const [customFields, setCustomFields] = useState<CustomValues>(item?.customFields ?? {});
  // The company's own fields, checked as the server will (required, numbers, dates, choices); shown once Save is tried.
  const companyFields = useCustomFields('item');
  const customErrors = customFieldErrors(companyFields, 'item', customFields, tr);
  const [customTried, setCustomTried] = useState(false);

  const [unitOpen, setUnitOpen] = useState(false);
  const [taxOpen, setTaxOpen] = useState(false);
  // The HSN/SAC master, searched as it is typed: a pick fills the code only (the description and rate stay as set).
  const [hsnOpen, setHsnOpen] = useState(false);
  const pickHsn = (match: HsnMatch) => {
    if (match.code) setHsnCode(match.code);
    setHsnOpen(false);
  };
  const [categoryOpen, setCategoryOpen] = useState(false);
  const [brandOpen, setBrandOpen] = useState(false);
  // Errors from the last save, each gone as soon as its field is changed.
  const [errors, setErrors] = useSavedErrors<'name' | 'sku' | 'hsn' | 'openingStockDate'>({ name, sku, hsn: hsnCode, openingStockDate });
  // Only a new tracked item takes an opening stock, and so its date.
  const takesOpeningStock = !item && type === 'goods' && trackInventory && hasInventory;

  // An existing item is saved only once something on it has changed; a new one is checked on Save.
  const changed = useDirty([type, name, sku, description, unit, salePrice, purchasePrice, taxCategoryId, hsnCode, gst, barcode, trackInventory, openingStock, openingStockDate, reorderLevel, active, categoryId, brandId, customFields]);
  const canSave = !item || changed;

  const category = taxCategories.find((c) => c.id === taxCategoryId);
  const showGst = gstRegistered || !!gst;
  useGstRateSync(gst, setGst, category, showGst);
  const categoryName = categoryId ? itemCategories.find((c) => c.id === categoryId)?.name : undefined;
  const brandName = brandId ? brands.find((b) => b.id === brandId)?.name : undefined;
  const customInvalid = customTried && Object.keys(customErrors).length > 0;
  // In the More details fold with the retail fields on; in the form itself without them.
  const descriptionField = <TextField label={tr('inventory:form.description')} value={description} onChangeText={setDescription} placeholder={tr('inventory:form.descriptionHint')} multiline />;
  const customFieldsSection = <CustomFieldsSection entity="item" values={customFields} onChange={setCustomFields} errors={customTried ? customErrors : undefined} />;
  const activeField = <SwitchField label={tr('inventory:form.active')} description={tr('inventory:form.activeHint')} value={active} onValueChange={setActive} />;
  // What each fold holds, in a line, while it is shut.
  const moreSummary =
    [sku.trim(), type === 'goods' ? barcode.trim() : '', categoryName, brandName, description.trim(), active ? '' : tr('inventory:form.fold.inactive')]
      .filter(Boolean)
      .join(' · ') || tr('inventory:form.fold.moreEmpty');
  const stockSummary = trackInventory
    ? [
        tr('inventory:form.fold.tracked'),
        Number(openingStock) ? tr('inventory:form.fold.opening', { qty: `${openingStock} ${unit}` }) : '',
        Number(reorderLevel) ? tr('inventory:form.fold.reorder', { qty: `${reorderLevel} ${unit}` }) : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : tr('inventory:form.fold.notTracked');
  // A product, with the stock module on, keeps its unit and stock together in one fold.
  const stockFold = type === 'goods' && hasInventory;
  const unitField = <PickerField label={tr('inventory:form.unit')} value={unitLabel(unit)} onPress={() => setUnitOpen(true)} icon="ruler" disabled={type === 'service'} hint={type === 'service' ? tr('inventory:form.serviceUnitHint') : undefined} />;

  /**
   * After "Save & add another": a clean form for the next item, keeping what tends to
   * repeat in a run of them (goods or service, unit, tax rate, category, brand).
   */
  const resetForAnother = () => {
    setName('');
    setSku('');
    setDescription('');
    setSalePrice('');
    setPurchasePrice('');
    setHsnCode('');
    setBarcode('');
    setOpeningStock('');
    setReorderLevel('');
    setErrors({});
    setGst(undefined);
    // Straight back into the name, for the next one.
    requestAnimationFrame(() => (globalThis.document?.getElementById('item-form-name') as HTMLElement | null)?.focus());
  };

  const save = async (another = false) => {
    if (!canSave) return;
    const next: Errors<'name' | 'sku' | 'hsn' | 'openingStockDate'> = {
      name: required(name, tr('inventory:form.itemName')),
      hsn: validHsn(hsnCode, { required: hsnRequired }),
      openingStockDate: takesOpeningStock && openingStockDate > today() ? tr('inventory:form.openingStockDateFuture') : undefined,
    };
    // Left blank, a new item gets the next free SKU from the server when it is created.
    const skuValue = sku.trim().toUpperCase() || (item?.sku ?? '');
    if (skuValue && existing.some((i) => i.sku === skuValue && i.id !== item?.id)) {
      next.sku = tr('inventory:form.skuTaken');
    }
    setErrors(next);
    setCustomTried(true);
    if (hasErrors(next) || Object.keys(customErrors).length) {
      focusFirstInvalid();
      return;
    }

    const record: Item = {
      id: item?.id ?? uid('itm'),
      companyId: item?.companyId ?? activeCompanyId,
      sku: skuValue,
      name: name.trim(),
      description: description.trim() || undefined,
      type,
      unit: type === 'service' ? 'NOS' : unit,
      salePrice: salePrice ? fromMajor(salePrice, baseCurrency) : zero(baseCurrency),
      purchasePrice: purchasePrice ? fromMajor(purchasePrice, baseCurrency) : zero(baseCurrency),
      taxCategoryId,
      hsnCode: hsnCode.trim() || undefined,
      barcode: barcode.trim() || undefined,
      trackInventory: type === 'goods' ? trackInventory : false,
      // Capital goods are goods; a service never is one.
      // Capital goods are goods, and only a service follows the highest rate.
      gst: gst ? { ...gst, ...(type === 'service' && { capitalGoods: undefined }), ...(type !== 'service' && { followsHighestRate: undefined }) } : gst,
      // A service keeps no stock (the server refuses one with any): what was typed while it was goods goes.
      openingStock: type === 'goods' ? Number(openingStock) || 0 : 0,
      openingStockDate: takesOpeningStock ? openingStockDate : item?.openingStockDate,
      reorderLevel: Number(reorderLevel) || 0,
      imageUri: item?.imageUri,
      categoryId: categoryId || undefined,
      brandId: brandId || undefined,
      customFields,
      status: active ? 'active' : 'inactive',
      createdAt: item?.createdAt ?? nowISO(),
    };

    const res = await serverSave(() => saveItem(record), item ? tr('inventory:form.updated') : tr('inventory:form.added'), { icon: 'tag-check-outline', detail: record.name });
    if (!res) return;
    const id = res.id ?? record.id;
    if (item) goBack(`/(app)/catalog/items/${item.id}`);
    else if (another) resetForAnother();
    else if (params.from === FROM_DOCUMENT && router.canGoBack()) {
      // Back to the document it was made from, which adds it as a line.
      handBack({ kind: 'item', record: { ...record, id } });
      router.back();
    } else router.replace(`/(app)/catalog/items/${id}`);
  };
  useSaveShortcut(() => void save(), !saving && canSave, item ? undefined : () => void save(true));
  // Enter in a field saves, as Save does; never a link left focused behind the form (the sidebar's list).
  useEnterToSave(() => void save(), !saving && canSave);

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <FormContainer>
        <ScrollView
          contentContainerStyle={{ padding: t.spacing.lg, paddingBottom: t.spacing.xxxl, gap: t.spacing.lg }}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={SHOW_SCROLLBAR}
        >
          {/* A saved item stays a product or a service: its documents and stock were made as one. */}
          <FieldShell hint={item ? tr('inventory:form.typeLocked') : undefined}>
            <Segmented
              options={[
                { value: 'goods', label: tr('inventory:type.goods') },
                { value: 'service', label: tr('inventory:type.service') },
              ]}
              value={type}
              disabled={!!item}
              onChange={(v) => {
                if (v === type) return;
                if (v === 'service') {
                  // A service tracks no stock and is counted in NOS. What the product had is kept for the way back.
                  goodsChoices.current = { trackInventory, unit };
                  setTrackInventory(false);
                  setUnit('NOS');
                } else {
                  setTrackInventory(goodsChoices.current.trackInventory);
                  setUnit(goodsChoices.current.unit);
                }
                setType(v as ItemType);
              }}
            />
          </FieldShell>

          <TextField autoFocus={!item} id="item-form-name" label={tr('inventory:form.name')} value={name} onChangeText={setName} placeholder={tr('inventory:form.namePlaceholderFull')} error={errors.name} required icon="tag-outline" />
          {hasPos ? null : (
            <>
              {descriptionField}
              {customFieldsSection}
            </>
          )}

          <View style={{ flexDirection: 'row', gap: t.spacing.md }}>
            <AmountField label={tr('inventory:form.salePrice')} value={salePrice} onChangeValue={setSalePrice} currency={baseCurrency} containerStyle={{ flex: 1 }} />
            <AmountField label={tr('inventory:form.purchasePrice')} value={purchasePrice} onChangeValue={setPurchasePrice} currency={baseCurrency} containerStyle={{ flex: 1 }} />
          </View>

          {/* With stock to keep, the unit folds in with it; on its own it is one field, too little to fold. */}
          {stockFold ? null : unitField}
          <PickerField
            label={tr('inventory:form.taxRate')}
            value={category ? `${category.name} (${formatPercent(category.rate)})` : tr('inventory:form.select')}
            onPress={() => setTaxOpen(true)}
            icon="percent-outline"
          />
          <TextField
            label={type === 'goods' ? tr('inventory:form.hsnCode') : tr('inventory:form.sacCode')}
            value={hsnCode}
            onChangeText={(v) => setHsnCode(v.replace(/[^0-9]/g, '').slice(0, 8))}
            placeholder={type === 'goods' ? '84821011' : '998719'}
            keyboardType="number-pad"
            icon="numeric"
            hint={tr('inventory:form.hsnHint')}
            error={shownError(hsnCode, liveHsn, errors.hsn)}
            required={hsnRequired}
          />
          <Button title={tr('inventory:form.hsnSearch')} variant="ghost" size="sm" icon="magnify" onPress={() => setHsnOpen(true)} style={{ alignSelf: 'flex-start', marginTop: -t.spacing.sm }} />
          {/* What most items leave as it is, each folded to a line that says what is set. */}
          {showGst ? (
            <FoldRow title={tr('inventory:form.fold.gst')} summary={gstSummary(tr, gst)}>
              <GstTreatmentFields value={gst} onChange={setGst} type={type} taxCategory={category} />
            </FoldRow>
          ) : null}

          {stockFold ? (
            <FoldRow title={tr('inventory:form.section.unitStock')} summary={`${unitLabel(unit)} · ${stockSummary}`} open={!!errors.openingStockDate}>
              {unitField}
              <SwitchField
                label={tr('inventory:form.trackStock')}
                description={tr('inventory:form.trackStockHintFull')}
                value={trackInventory}
                onValueChange={setTrackInventory}
              />
              {trackInventory ? (
                <View style={{ flexDirection: 'row', gap: t.spacing.md }}>
                  <TextField
                    label={tr('inventory:form.openingStock')}
                    value={openingStock}
                    onChangeText={(v) => setOpeningStock(v.replace(/[^0-9.]/g, ''))}
                    placeholder="0"
                    keyboardType="decimal-pad"
                    containerStyle={{ flex: 1 }}
                    editable={!item}
                    hint={item ? tr('inventory:form.openingLocked') : undefined}
                  />
                  <TextField
                    label={tr('inventory:form.reorderLevel')}
                    value={reorderLevel}
                    onChangeText={(v) => setReorderLevel(v.replace(/[^0-9.]/g, ''))}
                    placeholder="0"
                    keyboardType="decimal-pad"
                    containerStyle={{ flex: 1 }}
                    hint={tr('inventory:form.reorderHint')}
                  />
                </View>
              ) : null}
              {takesOpeningStock ? (
                <DateField
                  label={tr('inventory:form.openingStockDate')}
                  value={openingStockDate}
                  onChange={setOpeningStockDate}
                  maximumDate={new Date()}
                  error={errors.openingStockDate}
                  hint={tr('inventory:form.openingStockDateHint')}
                />
              ) : item?.openingStockDate && trackInventory ? (
                <TextField label={tr('inventory:form.openingStockDate')} value={formatDate(item.openingStockDate)} editable={false} icon="calendar" />
              ) : null}
            </FoldRow>
          ) : null}

          {/* With the retail fields on, they fold here with the rest; opens by itself for a field to fix
              (a SKU already taken, one of the company's own fields). Off, there is too little to fold. */}
          {hasPos ? (
            <FoldRow title={tr('inventory:form.fold.more')} summary={moreSummary} open={!!errors.sku || customInvalid}>
              <TextField
                label={tr('inventory:form.sku')}
                value={sku}
                onChangeText={(v) => setSku(v.toUpperCase())}
                placeholder={tr('inventory:form.skuHint')}
                autoCapitalize="characters"
                icon="barcode"
                error={errors.sku}
              />
              {type === 'goods' ? <TextField label={tr('inventory:form.barcode')} value={barcode} onChangeText={setBarcode} placeholder={tr('inventory:form.barcodePlaceholder')} icon="barcode-scan" /> : null}
              {descriptionField}
              <PickerField label={tr('inventory:form.category')} value={categoryName ?? tr('inventory:form.none')} onPress={() => setCategoryOpen(true)} icon="tag-outline" />
              <PickerField label={tr('inventory:form.brand')} value={brandName ?? tr('inventory:form.none')} onPress={() => setBrandOpen(true)} icon="star-circle-outline" />
              {customFieldsSection}
              {activeField}
            </FoldRow>
          ) : (
            activeField
          )}
        </ScrollView>

        <FormActions>
          <Button shortcut="S" title={item ? tr('inventory:form.saveChanges') : tr('common:quickAction.addItem')} onPress={() => void save()} loading={saving} disabled={blocked || !!liveHsn || !canSave} fullWidth />
          {item ? null : (
            <Button title={tr('common:action.saveAndAddAnother')} variant="ghost" onPress={() => void save(true)} loading={saving} disabled={blocked || !!liveHsn} fullWidth />
          )}
        </FormActions>

        <SelectSheet
          visible={unitOpen}
          onClose={() => setUnitOpen(false)}
          title={tr('inventory:form.unit')}
          options={unitsFor(type).map((u) => ({ value: u.code, label: u.name, trailing: u.shortName ?? u.code }))}
          value={unit}
          onSelect={setUnit}
        />
        <SelectSheet
          visible={taxOpen}
          onClose={() => setTaxOpen(false)}
          title={tr('inventory:form.taxRate')}
          options={taxCategories.map((c) => ({ value: c.id, label: c.name, description: c.description, trailing: formatPercent(c.rate), ...taxChoice(tr, c, undefined, { keepId: item?.taxCategoryId, forItem: true }) }))}
          value={taxCategoryId}
          onSelect={setTaxCategoryId}
          searchable={false}
        />
        <HsnSearchSheet visible={hsnOpen} onClose={() => setHsnOpen(false)} value={hsnCode} onPick={pickHsn} />
        <SelectSheet
          visible={categoryOpen}
          onClose={() => setCategoryOpen(false)}
          title={tr('inventory:form.category')}
          options={[{ value: '', label: tr('inventory:form.none') }, ...itemCategories.map((c) => ({ value: c.id, label: c.name }))]}
          value={categoryId}
          onSelect={setCategoryId}
        />
        <SelectSheet
          visible={brandOpen}
          onClose={() => setBrandOpen(false)}
          title={tr('inventory:form.brand')}
          options={[{ value: '', label: tr('inventory:form.none') }, ...brands.map((b) => ({ value: b.id, label: b.name }))]}
          value={brandId}
          onSelect={setBrandId}
        />
      </FormContainer>
    </KeyboardAvoidingView>
  );
}
