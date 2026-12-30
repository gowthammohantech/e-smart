import en from '../locales/en';
import ta from '../locales/ta';
import { NAMESPACES } from '../config';

type Tree = { [k: string]: string | string[] | Tree };

/** Every leaf path in a namespace, e.g. `action.save`. */
function leaves(tree: Tree, prefix = ''): string[] {
  return Object.entries(tree).flatMap(([k, v]) => {
    const path = prefix ? `${prefix}.${k}` : k;
    return typeof v === 'object' && !Array.isArray(v) ? leaves(v as Tree, path) : [path];
  });
}

function leafAt(tree: Tree, path: string): string | string[] | undefined {
  return path.split('.').reduce<unknown>((acc, k) => (acc as Tree)?.[k], tree) as
    | string
    | string[]
    | undefined;
}

function entries(tree: Tree): [string, string][] {
  return leaves(tree)
    .map((p) => [p, leafAt(tree, p)] as const)
    .filter((e): e is readonly [string, string] => typeof e[1] === 'string')
    .map(([p, v]) => [p, v]);
}

const catalogues = { en: en as unknown as Record<string, Tree>, ta: ta as unknown as Record<string, Tree> };

/** `{{name}}` placeholders, ignoring i18next formatting suffixes. */
function params(value: string): string[] {
  return [...value.matchAll(/\{\{\s*([^},\s]+)[^}]*\}\}/g)].map((m) => m[1]).sort();
}

/**
 * Latin runs allowed inside a Tamil value: statutory identifiers, brand names
 * and unit tokens that deliberately stay in the Latin script. Anything else
 * Latin in a `ta` value means the key was never translated — key parity cannot
 * catch that, because a copy-pasted English value has a perfectly valid key.
 */
const TA_LATIN_ALLOWLIST = new RegExp(
  `^(${[
    'GST|GSTIN|GSTN|GSTR|IFF|PMT|CMP|HSN|SAC|ITC|RCM|QRMP|TDS|TCS|TAN|BSR|GTA|MSME|UQC|IRN|IRP|PAN|TRN|CGST|SGST|IGST|VAT|LUT|B2B|B2C|FY|PDF|OTP|CSV|PNG|JPEG|MB|QR|UPI|IFSC|ISD|RBI|MSMED|OCR|SKU|HSN|PO|SEZ|UTR|LR|ID|URP|GSP|EVC|ARN|IRN|IRP|EWB|EWBs|HDFC|ERP|SDK|Expo|Storyset|Gati|Logistics|TRANSIN|JSON|Part-A|Part-B|AI|Google|WhatsApp|Lixi|Elixir|Books|Smart|ERP|Basic|Pro|Business|Free|K|L|Cr|M|B|AM|PM|e|E',
    // Platforms and products, named as their makers write them ("Expo Go").
    'Android|iPhone|Go|Excel|xlsx|Tally|XML|SKF',
    // Keyboard keys, as printed on the key.
    'Enter|Esc',
    // The GST portal's own menu, which is English only ("Profile → Manage API Access").
    'Profile|Manage|API|Access|Returns|Download',
    // A word typed to confirm, exactly as the app checks it.
    'DELETE',
    // The Udyam (MSME) registration, by its own name, and its number's sample UDYAM-TN-02-0012345.
    'Udyam|UDYAM-TN',
    // GSTR-1 table codes, as the portal names them.
    'EXP|CDNR|CDNUR|AT|ATADJ|B2BA|B2CLA|B2CSA|EXPA|CDNRA|CDNURA|B2CL|B2CS|NIL|DOCS|AMEND|A|UIN',
    // E-invoice supply types, as the IRP schema names them.
    'SEZWP|SEZWOP|EXPWP|EXPWOP',
    // The postal code, which Indian forms call a PIN in every language.
    'PIN',
    // A GST challan's identifiers, as printed on PMT-06.
    'CPIN|CIN|BRN',
    // India's bank transfer systems, by the names banks print in every language.
    'NEFT|RTGS|IMPS',
  ].join('|')})$`,
);

function suspiciousLatin(value: string): string[] {
  const withoutParams = value
    // `{{count}}` is Latin by definition.
    .replace(/\{\{[^}]*\}\}/g, ' ')
    // Format examples stay verbatim in every language: an email or domain
    // sample, and identifiers that mix letters and digits such as the GSTIN
    // sample 27AABCV1234F1ZO. Prose words do neither.
    .replace(/[A-Za-z0-9._%+-]*@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, ' ')
    .replace(/\b(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z\d]+\b/g, ' ');
  return [...withoutParams.matchAll(/[A-Za-z][A-Za-z.'-]*/g)]
    .map((m) => m[0].replace(/[.'-]+$/, ''))
    .filter((w) => w && !TA_LATIN_ALLOWLIST.test(w));
}

describe('i18n catalogues', () => {
  it('ships the same namespaces in both locales', () => {
    expect(Object.keys(catalogues.en).sort()).toEqual([...NAMESPACES].sort());
    expect(Object.keys(catalogues.ta).sort()).toEqual([...NAMESPACES].sort());
  });

  describe.each([...NAMESPACES])('%s', (ns) => {
    const enNs = catalogues.en[ns];
    const taNs = catalogues.ta[ns];

    it('has identical key sets', () => {
      expect(leaves(taNs).sort()).toEqual(leaves(enNs).sort());
    });

    it('has no empty values', () => {
      for (const [locale, tree] of [['en', enNs], ['ta', taNs]] as const) {
        for (const [key, value] of entries(tree)) {
          expect(`${locale}:${ns}:${key}=${JSON.stringify(value)}`).toBe(
            `${locale}:${ns}:${key}=${JSON.stringify(value)}`,
          );
          expect(value.trim().length).toBeGreaterThan(0);
        }
      }
    });

    it('keeps the same interpolation params in both locales', () => {
      for (const [key, enValue] of entries(enNs)) {
        const taValue = leafAt(taNs, key);
        if (typeof taValue !== 'string') continue;
        expect({ key, params: params(taValue) }).toEqual({ key, params: params(enValue) });
      }
    });

    it('pairs every _one with an _other, and uses no other plural suffix', () => {
      for (const [locale, tree] of [['en', enNs], ['ta', taNs]] as const) {
        const keys = leaves(tree);
        for (const key of keys) {
          const suffix = /_(\w+)$/.exec(key)?.[1];
          if (!suffix) continue;
          // Both locales are CLDR two-category (one/other).
          expect({ locale, key, suffix }).toEqual({ locale, key, suffix: expect.stringMatching(/^(one|other)$/) });
          const sibling = suffix === 'one' ? key.replace(/_one$/, '_other') : key.replace(/_other$/, '_one');
          expect(`${locale}:${ns}:${sibling}`).toBe(
            keys.includes(sibling) ? `${locale}:${ns}:${sibling}` : `${locale}:${ns}:${sibling} (missing)`,
          );
        }
      }
    });

    /**
     * `{{kind}}` and friends end in any consonant or vowel, so a case suffix
     * glued straight on ("{{kind}}க்கு") gives forms like ஆர்டர்க்கு. Either
     * hyphenate it, as numbers do ("{{number}}-ஐ"), or put the suffix on a
     * noun after the placeholder ("{{kind}} ஆவணத்துக்கு").
     */
    it('never glues a Tamil case suffix onto a placeholder', () => {
      for (const [key, value] of entries(taNs)) {
        expect({ key, glued: /\}\}[஀-௿]/.test(value) }).toEqual({ key, glued: false });
      }
    });

    /**
     * வரி is "tax"; a document line is வரிசை. With both in the same editor, a
     * "line" rendered as வரி reads as "tax" ("HSN is required on every tax").
     */
    it('translates a document line as வரிசை, not வரி', () => {
      for (const [key, enValue] of entries(enNs)) {
        const taValue = leafAt(taNs, key);
        if (typeof taValue !== 'string' || !/\blines?\b/i.test(enValue)) continue;
        const taxOnly = /வரி(?!சை)/.test(taValue) && !taValue.includes('வரிசை');
        expect({ key, taxOnly }).toEqual({ key, taxOnly: false });
      }
    });

    it('has no untranslated English left in the Tamil values', () => {
      for (const [key, value] of entries(taNs)) {
        expect({ key, latin: suspiciousLatin(value) }).toEqual({ key, latin: [] });
      }
    });
  });

  /**
   * The tab bar renders at fontSize 10 with up to seven tabs, and
   * `adjustsFontSizeToFit` is iOS-only — so on Android the labels have to fit
   * on their own. Tamil runs 30-40% longer than English, so the budget is
   * enforced rather than hoped for.
   */
  it('keeps every tab label within the 9-grapheme budget', () => {
    for (const [locale, cat] of Object.entries(catalogues)) {
      const tabs = (cat.nav as Tree)?.tab;
      if (!tabs) continue;
      // The bar shows a section's short name (nav.tabBar) where its own is for the sidebar (Customers & Suppliers).
      const short = ((cat.nav as Tree)?.tabBar ?? {}) as Tree;
      for (const [key, full] of entries(tabs as Tree)) {
        const value = (short[key] as string | undefined) ?? full;
        expect({ locale, key, len: [...value].length }).toEqual({
          locale,
          key,
          len: expect.any(Number),
        });
        expect([...value].length).toBeLessThanOrEqual(9);
      }
    }
  });
});
