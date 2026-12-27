import { prisma } from '@/lib/prisma';

const senderId = 'm1';

export async function GET() {
  const balances = await prisma.pointBalance.findMany({ orderBy: { id: 'asc' } }); // READ:balances
  return Response.json(balances);
}

export async function POST(request: Request) {
  const { recipientId, amount } = await request.json();
  if (!Number.isInteger(amount) || amount <= 0) return Response.json({ error: 'Enter a whole number' }, { status: 400 });

  try {
    await prisma.$transaction(async (tx) => {
      const sender = await tx.pointBalance.update({ where: { id: senderId }, data: { points: { decrement: amount } } }); // WRITE:gift-debit
      if (sender.points < amount) throw new Error('Not enough points');
      await tx.pointBalance.update({ where: { id: recipientId }, data: { points: { increment: amount } } }); // WRITE:gift-credit
      await tx.gift.create({ data: { senderId, recipientId, amount } });
    });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : 'Could not send' }, { status: 400 });
  }
  return Response.json({ ok: true });
}
