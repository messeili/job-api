CREATE TABLE products (
  sku text PRIMARY KEY,
  name text NOT NULL,
  price_cents int NOT NULL CHECK (price_cents >= 0),
  category text NOT NULL,
  stock int NOT NULL DEFAULT 0 CHECK (stock >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_sku text NOT NULL REFERENCES products (sku),
  quantity int NOT NULL CHECK (quantity > 0),
  unit_price_cents int NOT NULL CHECK (unit_price_cents >= 0),
  category text NOT NULL,
  ordered_at timestamptz NOT NULL
);
CREATE INDEX idx_orders_ordered_at ON orders (ordered_at);

INSERT INTO products (sku, name, price_cents, category, stock) VALUES
  ('ELEC-001', 'Wireless Mouse',            2499, 'electronics', 140),
  ('ELEC-002', 'Mechanical Keyboard',       8999, 'electronics',  75),
  ('ELEC-003', 'USB-C Hub 7-in-1',          4599, 'electronics', 110),
  ('ELEC-004', 'Noise-Cancelling Headset', 15999, 'electronics',  45),
  ('ELEC-005', '27" IPS Monitor',          27999, 'electronics',  30),
  ('ELEC-006', '1080p Webcam',              5999, 'electronics',  90),
  ('ELEC-007', 'Portable SSD 1TB',         11999, 'electronics',  60),
  ('ELEC-008', 'Smart Speaker',             7999, 'electronics',  85),
  ('HOME-001', 'French Press',              3499, 'home',        120),
  ('HOME-002', 'Cast Iron Skillet',         4999, 'home',         95),
  ('HOME-003', 'Robot Vacuum',             34999, 'home',         25),
  ('HOME-004', 'LED Desk Lamp',             2999, 'home',        150),
  ('HOME-005', 'Air Purifier',             18999, 'home',         40),
  ('HOME-006', 'Knife Set 6-Piece',         8499, 'home',         70),
  ('HOME-007', 'Electric Kettle',           4299, 'home',        130),
  ('HOME-008', 'Weighted Blanket',          6999, 'home',         80),
  ('SPRT-001', 'Yoga Mat',                  2899, 'sports',      160),
  ('SPRT-002', 'Adjustable Dumbbells',     24999, 'sports',       35),
  ('SPRT-003', 'Trail Running Shoes',      12999, 'sports',       65),
  ('SPRT-004', 'Insulated Water Bottle',    2499, 'sports',      200),
  ('SPRT-005', 'Resistance Band Set',       1999, 'sports',      180),
  ('SPRT-006', 'Cycling Helmet',            7499, 'sports',       55),
  ('SPRT-007', 'Foam Roller',               2699, 'sports',      140),
  ('SPRT-008', 'Jump Rope Pro',             1499, 'sports',      220),
  ('BOOK-001', 'Designing Data Systems',    4599, 'books',       100),
  ('BOOK-002', 'The Pragmatic Coder',       3999, 'books',       115),
  ('BOOK-003', 'Postgres Deep Dive',        5499, 'books',        70),
  ('BOOK-004', 'Distributed by Default',    4899, 'books',        85),
  ('BOOK-005', 'Refactoring Rituals',       4299, 'books',        95),
  ('BOOK-006', 'The Queue Book',            3599, 'books',       125),
  ('BOOK-007', 'APIs You Can Trust',        4099, 'books',       105),
  ('BOOK-008', 'Observability Field Guide', 4799, 'books',        90),
  ('TOYS-001', 'Building Blocks 500pc',     5999, 'toys',         75),
  ('TOYS-002', 'RC Off-Road Car',           8999, 'toys',         50),
  ('TOYS-003', 'Puzzle 1000 Pieces',        1999, 'toys',        140),
  ('TOYS-004', 'Plush Dinosaur XL',         2999, 'toys',        120),
  ('TOYS-005', 'Science Experiment Kit',    4499, 'toys',         85),
  ('TOYS-006', 'Wooden Train Set',          6499, 'toys',         60),
  ('TOYS-007', 'Board Game: Orbit',         3999, 'toys',         95),
  ('TOYS-008', 'Magnetic Tiles 100pc',      7999, 'toys',         70);

-- Deterministic fixture orders: every value is derived from md5(i) — a pure
-- function of the series index — so re-running the migration on a fresh
-- database always produces the same 1000 rows (timestamps are offsets from
-- now() at seed time, spread over the trailing 60 days).
WITH prods AS (
  SELECT sku,
         price_cents,
         category,
         row_number() OVER (ORDER BY sku) AS rn,
         count(*) OVER () AS total
  FROM products
)
INSERT INTO orders (product_sku, quantity, unit_price_cents, category, ordered_at)
SELECT p.sku,
       1 + (h.h1 % 5),
       p.price_cents,
       p.category,
       now() - make_interval(mins => h.h2 % (60 * 24 * 60))
FROM generate_series(1, 1000) AS i
CROSS JOIN LATERAL (
  SELECT (('x' || substr(md5(i::text), 1, 8))::bit(32)::int & 2147483647) AS h1,
         (('x' || substr(md5(i::text), 9, 8))::bit(32)::int & 2147483647) AS h2
) AS h
JOIN prods p ON p.rn = 1 + (h.h1 % p.total);
