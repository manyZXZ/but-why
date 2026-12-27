DROP TABLE IF EXISTS bookings, members, subscriptions, point_balances, gifts, events, games, tabs, menu_items,
  wallets, stamp_cards, shows, accounts, scores, profiles, jars, cart_items, invoices, feedback;

CREATE TABLE bookings (id serial PRIMARY KEY, guest text NOT NULL, day date NOT NULL, seats integer NOT NULL, phone text NOT NULL);
INSERT INTO bookings (guest, day, seats, phone) VALUES
  ('Ada', '2027-01-08', 4, '555-0101'), ('Bruno', '2027-01-09', 2, '555-0102'), ('Cleo', '2027-01-09', 6, '555-0103');

CREATE TABLE members (id text PRIMARY KEY, handle text NOT NULL UNIQUE, name text NOT NULL, city text NOT NULL);
INSERT INTO members VALUES ('m1', 'ada', 'Ada Lovell', 'Leeds'), ('m2', 'bruno', 'Bruno Diaz', 'Porto');

CREATE TABLE subscriptions (id text PRIMARY KEY, email text NOT NULL, digest text NOT NULL);
INSERT INTO subscriptions VALUES ('m1', 'ada@example.com', 'weekly');

CREATE TABLE point_balances (id text PRIMARY KEY, name text NOT NULL, points integer NOT NULL);
INSERT INTO point_balances VALUES ('m1', 'Ada', 100), ('m2', 'Bruno', 40);
CREATE TABLE gifts (id serial PRIMARY KEY, sender_id text NOT NULL, recipient_id text NOT NULL, amount integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE events (id integer PRIMARY KEY, title text NOT NULL, going integer NOT NULL);
INSERT INTO events VALUES (1, 'Catan night', 7), (2, 'Co-op Sunday', 3);

CREATE TABLE games (id integer PRIMARY KEY, title text NOT NULL, copies integer NOT NULL);
INSERT INTO games VALUES (1, 'Azul', 3), (2, 'Carcassonne', 5), (3, 'Wingspan', 2);

CREATE TABLE tabs (id text PRIMARY KEY, table_name text NOT NULL, cups integer NOT NULL, total_cents integer NOT NULL);
INSERT INTO tabs VALUES ('t4', 'Table 4', 2, 640);

CREATE TABLE menu_items (id integer PRIMARY KEY, name text NOT NULL, price_cents integer NOT NULL);
INSERT INTO menu_items VALUES (1, 'Flat white', 320), (2, 'Cinnamon bun', 275);

CREATE TABLE wallets (id text PRIMARY KEY, owner text NOT NULL, coins integer NOT NULL);
INSERT INTO wallets VALUES ('m1', 'Ada', 50);

CREATE TABLE stamp_cards (id text PRIMARY KEY, holder text NOT NULL, stamps integer NOT NULL);
INSERT INTO stamp_cards VALUES ('c1', 'Ada', 12);

CREATE TABLE shows (id text PRIMARY KEY, title text NOT NULL, seats_left integer NOT NULL);
INSERT INTO shows VALUES ('quiz', 'Winter quiz night', 18);

CREATE TABLE accounts (id text PRIMARY KEY, nickname text NOT NULL, points integer NOT NULL);
INSERT INTO accounts VALUES ('m1', 'MeepleMaster', 120);

CREATE TABLE scores (id text PRIMARY KEY, name text NOT NULL, coins integer NOT NULL);
INSERT INTO scores VALUES ('s1', 'Ada', 20), ('s2', 'Bruno', 20), ('s3', 'Cleo', 45);

CREATE TABLE profiles (id text PRIMARY KEY, name text NOT NULL, level integer NOT NULL);
INSERT INTO profiles SELECT 'p' || n, 'Player ' || n, 1 + (n * 7) % 30 FROM generate_series(1, 20) AS n;

CREATE TABLE jars (id text PRIMARY KEY, label text NOT NULL, coins integer NOT NULL);
INSERT INTO jars VALUES ('tips', 'Staff tip jar', 300);

CREATE TABLE cart_items (id integer PRIMARY KEY, name text NOT NULL, price_cents integer NOT NULL, quantity integer NOT NULL);
INSERT INTO cart_items VALUES (1, 'Dice set', 850, 2), (2, 'Card sleeves', 400, 3);

CREATE TABLE invoices (id text PRIMARY KEY, seats integer NOT NULL, seat_price numeric(10,2) NOT NULL, issued_on date NOT NULL);
INSERT INTO invoices VALUES ('inv-204', 3, 12.50, '2026-12-01');

CREATE TABLE feedback (id serial PRIMARY KEY, author text NOT NULL, rating integer NOT NULL, comment text NOT NULL);
