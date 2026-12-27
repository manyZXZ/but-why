'use client';

import { use, type ReactNode } from 'react';

export default function PlayersLayout({ params, children }: { params: Promise<{ page: string }>; children: ReactNode }) {
  const { page } = use(params);

  return (
    <main>
      <h1>Players, page {page}</h1>
      {children}
    </main>
  );
}
