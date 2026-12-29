import { Price } from './Price';

export default function Page() {
  const total = 1499 * 2;
  return (
    <main>
      <h1>Plans</h1>
      <p>Setup <em>250 TL</em></p>
      <p>Pro <Price amount={1499} /></p>
      <strong>{total}</strong>
    </main>
  );
}
