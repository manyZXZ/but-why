'use server';

import { revalidatePath } from 'next/cache';
import { pool } from '@/lib/pool';

export async function saveDigest(formData: FormData) {
  const { memberId, digest } = Object.fromEntries(formData);
  await pool.query('UPDATE subscriptions SET digest = $1 WHERE id = $2', [digest, memberId]); // WRITE:digest
  revalidatePath('/settings');
}
