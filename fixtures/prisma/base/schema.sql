CREATE TYPE role_kind AS ENUM ('ADMIN', 'member_role');
CREATE TABLE users (
  id text PRIMARY KEY,
  email text NOT NULL UNIQUE,
  name text,
  coin_balance integer NOT NULL DEFAULT 50 CHECK (coin_balance > -1000),
  price numeric(10,2) NOT NULL DEFAULT 12.50,
  big bigint NOT NULL DEFAULT 9007199254740993,
  role role_kind NOT NULL DEFAULT 'member_role',
  created_at timestamp(3) NOT NULL DEFAULT '2026-12-27 09:00:00.123',
  bio text,
  meta jsonb,
  photo bytea,
  tags text[]
);
CREATE TABLE orders (id integer PRIMARY KEY, total numeric(10,2) NOT NULL, data jsonb, user_id text NOT NULL REFERENCES users(id));
INSERT INTO users (id, email) SELECT 'u' || n, 'u' || n || '@example.test' FROM generate_series(0, 39) n;
UPDATE users SET bio = repeat('x', 5000), meta = '{"a": {"b": 1}}', photo = '\x0102', tags = ARRAY['x', 'y'] WHERE id = 'u0';
INSERT INTO orders SELECT n, 10.50, NULL, 'u' || n % 2 FROM generate_series(1, 300) n;
