DROP TABLE IF EXISTS users;
CREATE TABLE users (id text PRIMARY KEY, name text NOT NULL, coins integer NOT NULL);
INSERT INTO users (id, name, coins)
SELECT 'u' || n, 'Player ' || n, 50 FROM generate_series(1, 20) AS n;
