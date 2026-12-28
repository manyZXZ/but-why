import { buy } from '../../../server/utils/db.mjs';

export const POST = async () => Response.json(await buy());
