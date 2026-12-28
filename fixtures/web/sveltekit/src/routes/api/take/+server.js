import { json } from '@sveltejs/kit';
import { take } from '../../../../server/utils/db.mjs';

export const POST = async ({ url }) => json(await take(Number(url.searchParams.get('id'))));
