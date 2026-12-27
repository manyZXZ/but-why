import { prisma } from '@/lib/prisma';

// Stands for the moderation service that checks new nicknames.
const checkNickname = (_nickname: string) => new Promise((resolve) => setTimeout(resolve, 1500));

export async function GET() {
  const account = await prisma.account.findUnique({ where: { id: 'm1' } }); // READ:account
  return Response.json(account);
}

export async function POST(request: Request) {
  const { nickname } = await request.json();
  if (!nickname?.trim()) return Response.json({ error: 'Nickname is required' }, { status: 400 });

  const account = await prisma.account.findUniqueOrThrow({ where: { id: 'm1' } });
  await checkNickname(nickname);

  await prisma.account.update({ where: { id: account.id }, data: { ...account, nickname: nickname.trim() } }); // WRITE:nickname
  return Response.json({ ok: true });
}
