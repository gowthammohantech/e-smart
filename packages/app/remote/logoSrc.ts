import { useEffect, useState } from 'react';
import type { Company } from '@esmart/core/types';
import { api } from './api';

/**
 * The company logo (and signature) as this device shows them (documents' preview and print, the design
 * screen, the business profile), inline as a data URI. Their `logoUri` / `signatureUri` are storage
 * links that expire within the hour and that a page or a phone may not load, so the image went missing;
 * through the API it always arrives. Until it has (or offline) the link is used, as before.
 */

type Slot = 'logo' | 'signature';
const uriOf = (company: Company, slot: Slot) => (slot === 'logo' ? company.logoUri : company.signatureUri);

/** Data URIs by company and image: a new image has a new link path, so it is fetched again. */
const loaded = new Map<string, string>();
const loading = new Map<string, Promise<string | undefined>>();

/** Which image a link is for: its path, without the signature that changes on every refresh. */
function imageKey(company: Company, slot: Slot): string | null {
  const uri = uriOf(company, slot);
  // A file just picked on this device (or already inline) needs nothing fetched.
  if (!uri || !/^https?:/i.test(uri)) return null;
  return `${company.id}|${slot}|${uri.split('?')[0]}`;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function base64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const [a, b = 0, c = 0] = [bytes[i], bytes[i + 1], bytes[i + 2]];
    const n = (a << 16) | (b << 8) | c;
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (i + 1 < bytes.length ? B64[(n >> 6) & 63] : '=') + (i + 2 < bytes.length ? B64[n & 63] : '=');
  }
  return out;
}

async function fetchImage(companyId: string, slot: Slot): Promise<string | undefined> {
  // Not from the browser's cache: the address is the same for every logo, so a kept copy is an old logo
  // (one changed on a phone came back as the first one on the web).
  const opts = { params: { path: { companyId } }, parseAs: 'arrayBuffer' as const, cache: 'no-store' as const };
  const { data, response } = slot === 'logo' ? await api.GET('/companies/{companyId}/logo', opts) : await api.GET('/companies/{companyId}/signature', opts);
  if (!data) return undefined;
  const mime = response.headers.get('content-type')?.split(';')[0].trim() || 'image/png';
  return `data:${mime};base64,${base64(new Uint8Array(data as unknown as ArrayBuffer))}`;
}

function load(key: string, companyId: string, slot: Slot): Promise<string | undefined> {
  let p = loading.get(key);
  if (!p) {
    p = fetchImage(companyId, slot)
      .then((uri) => {
        if (uri) loaded.set(key, uri);
        return uri;
      })
      .catch(() => undefined)
      // A failure (offline, signed out) is tried again the next time it is shown.
      .finally(() => loading.delete(key));
    loading.set(key, p);
  }
  return p;
}

function useImageSrc(company: Company | undefined, slot: Slot): string | undefined {
  const key = company ? imageKey(company, slot) : null;
  const [fetched, setFetched] = useState<{ key: string; uri: string } | null>(null);
  const companyId = company?.id;
  useEffect(() => {
    if (!key || !companyId || loaded.has(key)) return;
    let live = true;
    void load(key, companyId, slot).then((uri) => {
      if (live && uri) setFetched({ key, uri });
    });
    return () => {
      live = false;
    };
  }, [key, companyId, slot]);
  const uri = company ? uriOf(company, slot) : undefined;
  if (!uri) return undefined;
  if (!key) return uri;
  return loaded.get(key) ?? (fetched?.key === key ? fetched.uri : undefined) ?? uri;
}

/** The logo to pass as `logoSrc`: inline once fetched, the company's own `logoUri` until then. */
export function useLogoSrc(company: Company | undefined): string | undefined {
  return useImageSrc(company, 'logo');
}

/** The signature to show: inline once fetched, the company's own `signatureUri` until then. */
export function useSignatureSrc(company: Company | undefined): string | undefined {
  return useImageSrc(company, 'signature');
}
