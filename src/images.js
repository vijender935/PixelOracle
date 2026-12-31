import { IMAGE_EXTENSIONS, IMAGE_MIME_TYPES, MAX_IMAGE_BYTES } from './constants.js';

export function isSupportedImage(object) {
  const key = object?.key || '';
  if (!key || key.endsWith('/')) return false;
  const contentType = String(object?.httpMetadata?.contentType || '').toLowerCase().split(';')[0].trim();
  if (contentType) {
    return IMAGE_MIME_TYPES.has(contentType);
  }
  return IMAGE_EXTENSIONS.test(key);
}

export function assertImagePayload(bytes, contentType, key) {
  if (bytes.byteLength > MAX_IMAGE_BYTES) {
    throw new Error(`Image payload (${bytes.byteLength} bytes) exceeds ${MAX_IMAGE_BYTES} byte limit`);
  }
  const mime = String(contentType || '').toLowerCase().split(';')[0].trim();
  if (mime && !IMAGE_MIME_TYPES.has(mime) && !IMAGE_EXTENSIONS.test(key || '')) {
    throw new Error(`Unsupported file type for vision processing: ${contentType || key}`);
  }
}
