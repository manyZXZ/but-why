import { take } from '../../../server/utils/db.mjs';

export const POST = async ({ url }) => Response.json(await take(Number(url.searchParams.get('id'))));
