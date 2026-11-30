import { fileBlob } from './keptFiles';

/** A picked image as the Blob an upload sends, in a browser: read from its blob URL. Throws when it is gone. */
export async function imageBlob(uri: string): Promise<Blob> {
  return fileBlob(uri);
}
