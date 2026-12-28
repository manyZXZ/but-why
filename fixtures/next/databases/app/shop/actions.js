'use server';

import shop from 'shop-db';

export async function reserve(id) {
  return shop.failing(id);
}
