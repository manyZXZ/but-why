// A program that asks each of its ADDRESSES once and is done.
import { openAt } from './client.mjs';

const clients = process.env.ADDRESSES.split(' ').map((address) => openAt(address));
for (const client of clients) await client.user.count();
for (const client of clients) await client.$disconnect();
const end = performance.now();
console.log('done');
process.on('exit', () => console.log(performance.now() - end));
