import { prisma } from '@/lib/prisma';

export async function POST() {
  await prisma.account.update({ where: { id: 'm1' }, data: { points: { increment: 50 } } }); // WRITE:bonus
  return Response.json({ ok: true });
}
