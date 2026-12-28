import { json } from '@sveltejs/kit';
import { me } from '../../../../server/utils/db.mjs';

export const GET = async () => json(await me());
