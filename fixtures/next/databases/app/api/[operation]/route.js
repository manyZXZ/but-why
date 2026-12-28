import shop from 'shop-db';

export async function GET(request, { params }) {
  const { operation } = await params;
  if (operation === 'me' || operation === 'products') return Response.json(await shop[operation]());
  return new Response(null, { status: 404 });
}

export async function POST(request, { params }) {
  const { operation } = await params;
  if (operation === 'buy' || operation === 'daily') return Response.json(await shop[operation]());
  if (operation === 'take') return Response.json(await shop.take(Number(request.nextUrl.searchParams.get('id'))));
  return new Response(null, { status: 404 });
}
