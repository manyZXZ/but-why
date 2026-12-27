import { prisma } from '@/lib/prisma';

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const game = await prisma.game.update({ where: { id: Number(id) }, data: { copies: { decrement: 1 } } }); // WRITE:borrow
  return Response.json(game);
}
