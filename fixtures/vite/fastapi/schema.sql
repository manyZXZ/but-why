DROP TABLE IF EXISTS users;
CREATE TABLE users (id text PRIMARY KEY, name text NOT NULL, coins integer NOT NULL);
INSERT INTO users (id, name, coins)
WITH RECURSIVE players(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM players WHERE n < 20)
SELECT 'u' || n, 'Player ' || n, 50 FROM players;
