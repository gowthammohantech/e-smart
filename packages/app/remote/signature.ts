import type { Company } from '@esmart/core/types';
import { api } from './api';
import { applyEntity } from './apply';
import { LogoError, putImage, uploadMessage, type ImageUploadResponse } from './logo';

/**
 * The authorised signatory's signature, uploaded straight away. Unlike the logo
 * there's no offline queue: it is set once, from settings, while online, and the
 * screen says so if there's no connection. Errors are LogoErrors (refused or
 * unreadable) or network errors, as for the logo.
 */
// Sent as the logo is (see putImage): a phone's own networking reads the file, which Expo's fetch can't.
function send(companyId: string, uri: string): Promise<ImageUploadResponse> {
  return putImage(`/companies/${encodeURIComponent(companyId)}/signature`, uri, 'signature');
}

export async function uploadSignature(companyId: string, uri: string): Promise<void> {
  let res = await send(companyId, uri);
  // One retry after the API client has refreshed the session.
  if (res.status === 401) {
    await api.GET('/me').catch(() => undefined);
    res = await send(companyId, uri);
  }
  if (!res.ok) {
    const problem = (await res.json().catch(() => ({}))) as { detail?: string; title?: string; code?: string };
    throw new LogoError(uploadMessage(res.status, problem), res.status, problem.code);
  }
  const company = (await res.json()) as Company;
  applyEntity('company', { ...company, signatureUri: company.signatureUri });
}

export async function removeSignature(companyId: string): Promise<void> {
  await api.DELETE('/companies/{companyId}/signature', { params: { path: { companyId } } });
  // Removing bumped the company's version; pick it up so the next save isn't a conflict.
  const { data } = await api.GET('/companies/{companyId}', { params: { path: { companyId } } });
  if (data) applyEntity('company', { ...data, signatureUri: undefined });
}
