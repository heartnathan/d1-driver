// Public direct share link with Range support: /d/<token>[/<sub/path>] (no auth; see lib/shares.js).
import { handlePublic } from '../lib/shares.js';

export function onRequest(context) {
  return handlePublic(context, 'd');
}
