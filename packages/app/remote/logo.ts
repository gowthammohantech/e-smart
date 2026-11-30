import { Platform } from 'react-native';
import i18n from '@esmart/i18n';
import type { Company } from '@esmart/core/types';
import { useAppStore } from '../store/appStore';
import { api } from './api';
import { applyEntity } from './apply';
import { API_BASE_URL } from './config';
import { getTokens } from './tokens';
import { fileBlob } from './keptFiles';

/** The server refused the logo, or it can't be read. `status` also keeps it from being taken for a lost connection. */
export class LogoError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(message: string, status = 0, code?: string) {
    super(message);
    this.name = 'LogoError';
    this.status = status;
    this.code = code;
  }
}

/** What an upload the server refused tells the person: its own sentence when it wrote one, else the kind of problem. */
export function uploadMessage(status: number, problem: { detail?: string; title?: string; code?: string }): string {
  if (status === 413) return i18n.t('errors:remote.tooLarge') as string;
  if (status === 401) return i18n.t('errors:remote.sessionEnded') as string;
  if (status === 403) return i18n.t('errors:remote.noPermission') as string;
  // The server or its storage failing isn't the image's fault: said as that, not as a format problem.
  if (status >= 500) return i18n.t('errors:remote.tryLater') as string;
  const text = problem.detail?.trim();
  if (text && text !== problem.code && text !== problem.title && !/^[A-Z0-9_]+$/.test(text) && !/^HTTP \d{3}/.test(text)) return text;
  return i18n.t('errors:remote.imageUploadFailed') as string;
}

/** After this many failed attempts with the server reachable, the picked file is given up on. */

/** What an image upload answered: as much of a fetch Response as the callers read. */
export type ImageUploadResponse = { ok: boolean; status: number; json: () => Promise<unknown> };

/**
 * PUTs a picked image (the logo or signature) as multipart form data, with the session's token.
 *
 * In a browser the file is read into a Blob and sent with fetch. On a phone it goes through React
 * Native's own networking (XMLHttpRequest), which reads the file from its uri. Expo's fetch, which a
 * phone uses since Expo 57, takes no such file descriptor, and a Blob read there without expo-blob
 * reached the server as something other than the image, so it was refused as not a PNG or JPEG. The
 * server reads the real type from the bytes.
 */
export async function putImage(path: string, uri: string, name: string): Promise<ImageUploadResponse> {
  const tokens = await getTokens();
  const url = `${API_BASE_URL}${path}`;
  if (Platform.OS === 'web') {
    let blob: Blob;
    try {
      blob = await fileBlob(uri);
    } catch {
      throw new LogoError(i18n.t('errors:remote.imageGone') as string, 0, 'FILE_GONE');
    }
    const form = new FormData();
    form.append('file', blob, `${name}.${blob.type === 'image/png' ? 'png' : 'jpg'}`);
    return fetch(url, { method: 'PUT', headers: tokens ? { Authorization: `Bearer ${tokens.accessToken}` } : {}, body: form });
  }
  const png = /\.png(\?|$)/i.test(uri);
  const form = new FormData();
  form.append('file', { uri, name: `${name}.${png ? 'png' : 'jpg'}`, type: png ? 'image/png' : 'image/jpeg' } as unknown as Blob);
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    if (tokens) xhr.setRequestHeader('Authorization', `Bearer ${tokens.accessToken}`);
    xhr.onload = () =>
      resolve({
        ok: xhr.status >= 200 && xhr.status < 300,
        status: xhr.status,
        json: async () => JSON.parse(xhr.responseText || '{}') as unknown,
      });
    // No answer at all is a lost connection, said as one (a TypeError, as fetch throws).
    xhr.onerror = () => reject(new TypeError('Network request failed'));
    xhr.ontimeout = () => reject(new TypeError('Network request timed out'));
    xhr.send(form);
  });
}

function send(companyId: string, uri: string): Promise<ImageUploadResponse> {
  return putImage(`/companies/${encodeURIComponent(companyId)}/logo`, uri, 'logo');
}

/** Sends the image. A 401 gets one retry after the API client has refreshed the session. */
async function putLogo(companyId: string, uri: string): Promise<Company> {
  let res = await send(companyId, uri);
  if (res.status === 401) {
    await api.GET('/me').catch(() => undefined);
    res = await send(companyId, uri);
  }
  if (!res.ok) {
    const problem = (await res.json().catch(() => ({}))) as { detail?: string; title?: string; code?: string };
    throw new LogoError(uploadMessage(res.status, problem), res.status, problem.code);
  }
  return (await res.json()) as Company;
}

/** What shows for the company on this device: the picked file right away, the server's link once it has the logo. */
export function setLocalLogo(companyId: string, logoUri: string | undefined) {
  const { companies } = useAppStore.getState();
  useAppStore.setState({ companies: companies.map((c) => (c.id === companyId ? { ...c, logoUri } : c)) });
}

/**
 * Puts a logo on a company the server already knows. Throws a LogoError when
 * the server refuses it, and a network error when there is no connection.
 */
export async function uploadLogo(companyId: string, uri: string): Promise<void> {
  const company = await putLogo(companyId, uri);
  // An explicit undefined clears a stale link if the server somehow sent none.
  applyEntity('company', { ...company, logoUri: company.logoUri });
}

export async function removeLogo(companyId: string): Promise<void> {
  await api.DELETE('/companies/{companyId}/logo', { params: { path: { companyId } } });
  // Removing bumped the company's version; pick it up so the next save isn't a conflict.
  const { data } = await api.GET('/companies/{companyId}', { params: { path: { companyId } } });
  if (data) applyEntity('company', { ...data, logoUri: undefined });
  else setLocalLogo(companyId, undefined);
}

let linksRefreshedAt = 0;
/** The server's download links last an hour. */
const LINK_REFRESH_MS = 30 * 60_000;

/**
 * Keeps each company's logo and signature links fresh, and picks up either
 * changed on another device.
 */
export async function refreshLogoLinks(): Promise<void> {
  const { data } = await api.GET('/companies');
  const server = new Map((data?.data ?? []).map((c) => [c.id, c.logoUri as string | undefined]));
  const signatures = new Map((data?.data ?? []).map((c) => [c.id, c.signatureUri as string | undefined]));
  const stale = Date.now() - linksRefreshedAt > LINK_REFRESH_MS;
  const { companies } = useAppStore.getState();
  let changed = false;
  const next = companies.map((c) => {
    if (!server.has(c.id)) return c;
    let out = c;
    const sig = signatures.get(c.id);
    if (!(!!sig === !!c.signatureUri && !(sig && stale))) out = { ...out, signatureUri: sig };
    const link = server.get(c.id);
    // A new link every time would re-render every logo each refresh, so only swap when it matters.
    if (!(!!link === !!c.logoUri && !(link && stale))) out = { ...out, logoUri: link };
    if (out !== c) changed = true;
    return out;
  });
  if (changed) useAppStore.setState({ companies: next });
  if (stale) linksRefreshedAt = Date.now();
}
