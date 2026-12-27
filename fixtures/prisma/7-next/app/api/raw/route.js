import { prisma } from '../../../lib/db';

export async function GET(request) {
  const id = new URL(request.url).searchParams.get('id');
  const [rows] = await Promise.all([
    prisma.$queryRaw`SELECT coin_balance FROM users WHERE id = ${id}`, // raw
    prisma.user.findUnique({ where: { id } }), // model
  ]);
  return Response.json(rows);
}
