import { prisma } from '@/lib/db';

export async function GET(request: Request) {
  const id = new URL(request.url).searchParams.get('id') ?? 'u1';
  const user = await prisma.user.findUnique({ where: { id } }); // READ:me
  if (!user) return Response.json({ error: 'Not found' }, { status: 404 });
  return Response.json(user);
}
