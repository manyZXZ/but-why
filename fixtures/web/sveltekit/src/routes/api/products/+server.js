import { json } from '@sveltejs/kit';
import { products } from '../../../../server/utils/db.mjs';

export const GET = async () => json(await products());
