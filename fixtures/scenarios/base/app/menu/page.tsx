import { asc } from 'drizzle-orm';
import { unstable_cache } from 'next/cache';
import { db } from '@/lib/db';
import { euros } from '@/lib/money';
import { menuItems } from '@/lib/schema';

const getMenu = unstable_cache(
  async () => db.select().from(menuItems).orderBy(asc(menuItems.id)), // READ:menu
  ['menu-items'],
  { tags: ['menu'] },
);

export default async function Menu({ searchParams }: { searchParams: Promise<{ saved?: string }> }) {
  const [{ saved }, items] = await Promise.all([searchParams, getMenu()]);

  return (
    <main>
      <h1>Menu</h1>
      {saved && <p role="status">Price saved.</p>}
      <ul>
        {items.map((item) => (
          <li key={item.id}>
            {item.name}: <strong data-testid={`price-${item.id}`}>{euros(item.priceCents)}</strong>
            <form method="post" action="/api/menu" style={{ display: 'inline', marginLeft: '1rem' }}>
              <input type="hidden" name="id" value={item.id} />
              <input name="price" type="number" step="0.05" min="0" aria-label={`New price of ${item.name}`} required />{' '}
              <button>Save</button>
            </form>
          </li>
        ))}
      </ul>
    </main>
  );
}
