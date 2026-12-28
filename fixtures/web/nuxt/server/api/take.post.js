import { take } from '../utils/db.mjs';

export default defineEventHandler((event) => take(Number(getQuery(event).id)));
