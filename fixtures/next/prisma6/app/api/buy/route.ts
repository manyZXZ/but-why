import { prisma } from '@/lib/db';

const PRICE = 30;

export async function POST(request: Request) {
  const params = new URL(request.url).searchParams;
  const id = params.get('id') ?? 'u1';
  const user = await prisma.user.findUnique({ where: { id } }); // READ:buy
  if (!user || user.coins < PRICE) return Response.json({ error: 'Not enough coins' }, { status: 400 });

  // Stands for the call to the payment provider.
  await new Promise((resolve) => setTimeout(resolve, Number(params.get('wait') ?? 0)));

  const coins = user.coins - PRICE;
  await prisma.user.update({ where: { id }, data: { coins } }); // WRITE:buy
  return Response.json({ coins });
}
