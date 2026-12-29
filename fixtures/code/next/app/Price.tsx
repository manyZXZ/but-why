'use client';

export function Price({ amount }: { amount: number }) {
  const text = new Intl.NumberFormat('tr').format(amount);
  return (
    <span className="price">{text} TL</span>
  );
}
