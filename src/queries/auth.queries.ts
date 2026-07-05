/** SQL queries for API key authentication. */

/** Look up an API key by its SHA-256 hash.
 * @param $1 key_hash
 */
export const FIND_API_KEY_BY_HASH = `
  SELECT key_hash FROM api_keys WHERE key_hash = $1
`;
