import { defineHandlers } from '../../context';
import { accountHandlers } from './accounts';
import { branchNumberingHandlers } from './branchNumbering';
import { categoryHandlers } from './categories';
import { chargeNameHandlers } from './chargeNames';
import { numberingHandlers } from './numbering';
import { rateHandlers } from './rates';
import { transporterHandlers } from './transporters';
import { usageHandlers } from './usage';

/**
 * Settings: listTaxCategories, createTaxCategory, saveTaxCategory, removeTaxCategory, listExpenseCategories, createExpenseCategory, saveExpenseCategory, removeExpenseCategory, listPaymentAccounts, createPaymentAccount, savePaymentAccount, removePaymentAccount, listExchangeRates, createExchangeRate, saveExchangeRate, removeExchangeRate, listTransporters, createTransporter, saveTransporter, removeTransporter, listChargeNames, createChargeName, saveChargeName, refreshExchangeRates, listNumberingSeries, saveNumberingSeries, previewNextNumber, setBranchNumbering, listVoucherTypes, createVoucherType, saveVoucherType, listNumberingRows, createNumberingRow, saveNumberingRow, removeNumberingRow, copyNumberingYear, numberingOptions, getCompanyUsage.
 */
export const settingsHandlers = defineHandlers({
  ...categoryHandlers,
  ...accountHandlers,
  ...rateHandlers,
  ...transporterHandlers,
  ...chargeNameHandlers,
  ...numberingHandlers,
  ...branchNumberingHandlers,
  ...usageHandlers,
});

export { paymentAccountBalances } from './accounts';
