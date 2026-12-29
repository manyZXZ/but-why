import { plans } from './data/plans';
import { Price } from './Price';

export function App() {
  const total = plans.reduce((sum, { price }) => sum + price, 0);
  return (
    <main>
      <h1>Plans</h1>
      {plans.map(({ name, price }) => <p key={name}>{name} <Price amount={price} /></p>)}
      <p>Setup <em>250 TL</em></p>
      <p>Support <Price amount={7750} /></p>
      <strong>{total}</strong>
    </main>
  );
}
