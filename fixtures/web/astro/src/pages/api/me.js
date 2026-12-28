import { me } from '../../../server/utils/db.mjs';

export const GET = async () => Response.json(await me());
