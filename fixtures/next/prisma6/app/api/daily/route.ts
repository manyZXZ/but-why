import { prisma } from '@/lib/db';

export async function POST(request: Request) {
  const id = new URL(request.url).searchParams.get('id') ?? 'u1';
  const user = await prisma.user.update({ where: { id }, data: { coins: { increment: 100 } } }); // WRITE:daily
  return Response.json({ coins: user.coins });
}
