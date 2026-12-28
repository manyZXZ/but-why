import { json } from '@sveltejs/kit';
import { daily } from '../../../../server/utils/db.mjs';

export const POST = async () => json(await daily());
