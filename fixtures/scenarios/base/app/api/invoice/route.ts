import { prisma } from '@/lib/prisma';

export async function GET() {
  const invoice = await prisma.invoice.findUnique({ where: { id: 'inv-204' } }); // READ:invoice
  return Response.json(invoice);
}

export async function POST(request: Request) {
  const { seats } = await request.json();
  if (!Number.isInteger(seats) || seats < 1) return Response.json({ error: 'At least one seat' }, { status: 400 });

  await prisma.invoice.update({ where: { id: 'inv-204' }, data: { seats } }); // WRITE:seats
  return Response.json({ ok: true });
}
