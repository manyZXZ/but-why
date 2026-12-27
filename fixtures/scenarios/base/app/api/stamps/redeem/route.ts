import { prisma } from '@/lib/prisma';

const FREE_COFFEE = 10;

// Stands for the till, which has to print the voucher first.
const printVoucher = () => new Promise((resolve) => setTimeout(resolve, 1500));

export async function POST() {
  const card = await prisma.stampCard.findUnique({ where: { id: 'c1' } });
  if (!card || card.stamps < FREE_COFFEE) return Response.json({ error: 'Not enough stamps' }, { status: 400 });

  await printVoucher();

  const updated = await prisma.stampCard.update({ where: { id: card.id }, data: { stamps: card.stamps - FREE_COFFEE } }); // WRITE:redeem
  return Response.json(updated);
}
