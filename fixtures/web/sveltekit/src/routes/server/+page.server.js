import { products } from '../../../server/utils/db.mjs';

export const load = async () => ({ products: await products() });
