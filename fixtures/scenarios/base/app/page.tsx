import Link from 'next/link';

const pages = [
  ['bookings', 'Book a table'], ['profile', 'Your profile'], ['settings', 'Newsletter'], ['gift', 'Gift points'],
  ['events', 'Events'], ['library', 'Game library'], ['tab', 'Table tab'], ['menu', 'Menu'], ['wallet', 'Wallet'],
  ['stamps', 'Stamp card'], ['tickets', 'Tickets'], ['account', 'Account'], ['leaderboard', 'Leaderboard'],
  ['players', 'Players'], ['jar', 'Tip jar'], ['cart', 'Cart'], ['invoice', 'Invoice'], ['feedback', 'Feedback'],
];

export default function Home() {
  return (
    <main>
      <h1>Meeple Café</h1>
      <ul>
        {pages.map(([path, label]) => (
          <li key={path}><Link href={`/${path}`}>{label}</Link></li>
        ))}
      </ul>
    </main>
  );
}
