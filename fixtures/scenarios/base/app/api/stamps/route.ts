import { prisma } from '@/lib/prisma';

export async function GET() {
  const card = await prisma.stampCard.findUnique({ where: { id: 'c1' } }); // READ:card
  return Response.json(card);
}

export async function POST() {
  const card = await prisma.stampCard.update({ where: { id: 'c1' }, data: { stamps: { increment: 1 } } }); // WRITE:stamp
  return Response.json(card);
}
