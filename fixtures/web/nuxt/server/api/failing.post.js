import { failing } from '../utils/db.mjs';

export default defineEventHandler((event) => failing(Number(getQuery(event).id)));
