import { failing } from '../../../server/utils/db.mjs';

export const POST = async ({ url }) => Response.json(await failing(Number(url.searchParams.get('id'))));
