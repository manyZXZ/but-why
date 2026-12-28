DROP TABLE IF EXISTS users;
DROP TABLE IF EXISTS products;
CREATE TABLE users (id varchar(20) PRIMARY KEY, name varchar(80) NOT NULL, coins int NOT NULL);
CREATE TABLE products (id int PRIMARY KEY, name varchar(80) NOT NULL, price int NOT NULL, stock int NOT NULL);
INSERT INTO users (id, name, coins) VALUES ('u1', 'Mira', 50), ('u2', 'Jonas', 75);
-- Bowl and Vase have the same stock, 5, which is also the price of the Sticker and the id of the Plate.
-- Cap and Candle have the same stock, 24, which is also the price of the Lamp. The Clock costs as much as there are of it.
INSERT INTO products (id, name, price, stock) VALUES
  (1, 'Mug', 12, 31), (2, 'Cap', 15, 24), (3, 'Bowl', 9, 5), (4, 'Mug (blue)', 12, 44), (5, 'Plate', 8, 60), (6, 'Lamp', 24, 16), (7, 'Clock', 18, 18),
  (8, 'Vase', 35, 5), (9, 'Sticker', 5, 90), (10, 'Basket', 28, 37), (11, 'Candle', 7, 24), (12, 'Tray', 22, 13), (13, 'Stock pot', 49, 31), (14, 'Blanket', 55, 11);
