/** SQL queries for the catalog_import handler. */

/** Upsert a product row.
 * @param $1 sku
 * @param $2 name
 * @param $3 price_cents
 * @param $4 category
 * @param $5 stock
 */
export const UPSERT_PRODUCT = `
  INSERT INTO products (sku, name, price_cents, category, stock, updated_at)
  VALUES ($1, $2, $3, $4, $5, now())
  ON CONFLICT (sku) DO UPDATE SET
    name = EXCLUDED.name, price_cents = EXCLUDED.price_cents,
    category = EXCLUDED.category, stock = EXCLUDED.stock,
    updated_at = now()
`;
