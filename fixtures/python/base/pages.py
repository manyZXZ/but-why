def layout(title, body):
    return f"""<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>{title}</title></head>
  <body>
    <nav><a href="/">Home</a> <a href="/shop">Shop</a> <a href="/server">Server</a></nav>
    <main>{body}</main>
  </body>
</html>"""


HOME = """
  <h1 id="name"></h1>
  <p>Coins <strong id="coins"></strong></p>
  <button data-post="buy">Buy</button> <button data-post="daily">Daily reward</button>
  <script>
    async function load() {
      const user = await (await fetch('/api/me')).json();
      document.getElementById('name').textContent = user.name;
      document.getElementById('coins').textContent = user.coins;
    }
    for (const button of document.querySelectorAll('button')) button.addEventListener('click', async () => {
      await fetch('/api/' + button.dataset.post, { method: 'POST' });
      await load();
    });
    load();
  </script>"""

# One row of the table as the browser draws it. row() draws the same on the server.
ROW = """({ id, name, price, stock }) => `<tr data-product="${id}"><td>${name}</td><td class="price">${price}</td><td class="stock">${stock}</td>
  <td><button data-post="take">Take one</button> <button data-post="failing">Reserve</button></td></tr>`"""


def row(product):
    return f"""<tr data-product="{product['id']}"><td>{product['name']}</td><td class="price">{product['price']}</td><td class="stock">{product['stock']}</td>
  <td><button data-post="take">Take one</button> <button data-post="failing">Reserve</button></td></tr>"""


def table(rows):
    return f'<table><thead><tr><th>Product</th><th>Price</th><th>Stock</th><th></th></tr></thead><tbody id="products">{rows}</tbody></table>'


def home():
    return layout('Home', HOME)


def shop():
    return layout('Shop', f"""
  <h1>Shop</h1>
  <button id="sort">Cheapest first</button>
  {table('')}
  <script>
    const row = {ROW}, body = document.getElementById('products');
    let products = [];
    const draw = () => {{ body.innerHTML = products.map(row).join(''); }};
    async function load() {{
      products = await (await fetch('/api/products')).json();
      draw();
    }}
    document.getElementById('sort').addEventListener('click', () => {{
      products.sort((a, b) => a.price - b.price);
      draw();
    }});
    body.addEventListener('click', async ({{ target }}) => {{
      if (!target.dataset.post) return;
      await fetch('/api/' + target.dataset.post + '?id=' + target.closest('tr').dataset.product, {{ method: 'POST' }});
      await load();
    }});
    load();
  </script>""")


def server(products):
    """Drawn on the server. After a click it still shows what it showed before."""
    return layout('Server', f"""
  <h1>From the server</h1>
  {table(''.join(map(row, products)))}
  <script>
    document.getElementById('products').addEventListener('click', ({{ target }}) => {{
      if (target.dataset.post) fetch('/api/' + target.dataset.post + '?id=' + target.closest('tr').dataset.product, {{ method: 'POST' }});
    }});
  </script>""")
