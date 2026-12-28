import { daily } from '../../../server/utils/db.mjs';

export const POST = async () => Response.json(await daily());
