UPDATE users SET name = 'Mira' WHERE id = 'u1';
DROP TABLE IF EXISTS items;
CREATE TABLE items (id integer PRIMARY KEY, name text NOT NULL, price integer NOT NULL);
INSERT INTO items VALUES (1, 'Wizard hat', 30), (2, 'Healing potion', 45), (3, 'Treasure map', 120);
