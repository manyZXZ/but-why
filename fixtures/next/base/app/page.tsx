import Link from 'next/link';

export default function Home() {
  return (
    <main>
      <h1>Coin shop</h1>
      <ul>
        <li><Link href="/client">Shop</Link></li>
        <li><Link href="/server">Balance</Link></li>
      </ul>
    </main>
  );
}
