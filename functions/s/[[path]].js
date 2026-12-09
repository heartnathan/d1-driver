// Public share preview page: /s/<token>[/<sub/path>] (no auth; see lib/shares.js).
import { handlePublic } from '../lib/shares.js';

export function onRequest(context) {
  return handlePublic(context, 's');
}
