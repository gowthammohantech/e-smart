import { File } from 'expo-file-system';

/**
 * A picked image as the Blob an upload sends, on a phone. Expo's File is a Blob that Expo's fetch (the
 * phone's fetch since Expo 57) sends with the file's own bytes, as a browser sends its Blob: the logo and
 * signature go up the same way on both. (React Native's own Blob, read through `fetch(uri).blob()`, didn't
 * reach the server as the image.) Throws when the file is gone.
 */
export async function imageBlob(uri: string): Promise<Blob> {
  const file = new File(uri);
  if (!file.exists) throw new Error('The picked image is no longer on the device');
  return file as unknown as Blob;
}
