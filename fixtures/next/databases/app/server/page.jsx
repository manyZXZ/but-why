import shop from 'shop-db';
import Products from '../products';

export const dynamic = 'force-dynamic';

export default async function Server() {
  return <main><h1>From the server</h1><Products rows={await shop.products()} /></main>;
}
