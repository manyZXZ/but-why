import { json } from '@sveltejs/kit';
import { failing } from '../../../../server/utils/db.mjs';

export const POST = async ({ url }) => json(await failing(Number(url.searchParams.get('id'))));
