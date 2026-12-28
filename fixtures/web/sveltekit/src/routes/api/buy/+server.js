import { json } from '@sveltejs/kit';
import { buy } from '../../../../server/utils/db.mjs';

export const POST = async () => json(await buy());
