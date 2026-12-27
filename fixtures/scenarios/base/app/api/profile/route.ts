import { prisma } from '@/lib/prisma';

const memberId = 'm1';

export async function GET() {
  const member = await prisma.member.findUnique({ where: { id: memberId } }); // READ:profile
  return Response.json(member);
}

export async function POST(request: Request) {
  const { name, city } = await request.json();
  if (!name?.trim()) return Response.json({ error: 'Name is required' }, { status: 400 });

  await prisma.member.updateMany({ where: { handle: memberId }, data: { name: name.trim(), city } }); // WRITE:profile
  return Response.json({ ok: true });
}
