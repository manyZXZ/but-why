import type { ReactNode } from 'react';

export const metadata = { title: 'Meeple Café' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: 'system-ui, sans-serif', margin: '2rem', maxWidth: '40rem' }}>
        <p><a href="/">Meeple Café</a></p>
        {children}
      </body>
    </html>
  );
}
