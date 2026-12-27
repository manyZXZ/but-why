import { prisma } from '@/lib/prisma';

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const player = await prisma.profile.findUnique({ where: { id } }); // READ:player
  if (!player) return Response.json({ error: 'No such player' }, { status: 404 });
  return Response.json(player);
}
