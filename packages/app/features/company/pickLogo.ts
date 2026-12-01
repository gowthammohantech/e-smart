import { Platform } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';

/** The server takes PNG and JPEG up to this size. */
export const MAX_LOGO_BYTES = 5 * 1024 * 1024;

/** Longest side a logo or signature is kept at: far more than any printed page shows. */
const MAX_SIDE = 1200;

export type LogoPick = { uri: string } | { error: 'badType' | 'tooLarge' } | null;

/**
 * Opens the photo library for a logo. Returns null when the person backs out,
 * and an error name when the image can't be used, so the screen can say why
 * now rather than after an upload fails.
 *
 * No built-in crop step: asking for one makes iOS fall back to its slow
 * gallery screen and Android open a second screen after the pick.
 *
 * On a phone a big photo is scaled down first. The picker hands it over as a JPEG at full size, and a
 * 3.5 MB photo (an iPhone's HEIC, say) can come out larger than that: past the server's 5 MB, though the
 * photo itself was under it.
 */
export async function pickLogo(): Promise<LogoPick> {
  const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 0.7 });
  const asset = result.canceled ? undefined : result.assets[0];
  if (!asset) return null;
  if (asset.mimeType && !/^image\/(png|jpe?g)$/i.test(asset.mimeType)) return { error: 'badType' };
  if (Platform.OS !== 'web') {
    const big = Math.max(asset.width ?? 0, asset.height ?? 0) > MAX_SIDE || (asset.fileSize ?? 0) > MAX_LOGO_BYTES;
    if (big) {
      try {
        return { uri: await shrink(asset) };
      } catch {
        // Couldn't scale it: send it as it is, and the size check below (or the server's) has the last word.
      }
    }
  }
  if (asset.fileSize && asset.fileSize > MAX_LOGO_BYTES) return { error: 'tooLarge' };
  return { uri: asset.uri };
}

/** The image at most MAX_SIDE on its longer side; a PNG stays a PNG, so a logo's transparency is kept. */
async function shrink(asset: ImagePicker.ImagePickerAsset): Promise<string> {
  const wide = (asset.width ?? 0) >= (asset.height ?? 0);
  const context = ImageManipulator.manipulate(asset.uri);
  if (Math.max(asset.width ?? 0, asset.height ?? 0) > MAX_SIDE) context.resize(wide ? { width: MAX_SIDE } : { height: MAX_SIDE });
  const image = await context.renderAsync();
  const png = /png/i.test(asset.mimeType ?? '');
  const saved = await image.saveAsync(png ? { format: SaveFormat.PNG } : { format: SaveFormat.JPEG, compress: 0.85 });
  return saved.uri;
}
