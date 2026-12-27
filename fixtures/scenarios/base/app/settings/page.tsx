import { pool } from '@/lib/pool';
import { saveDigest } from './actions';

export const dynamic = 'force-dynamic';

export default async function Newsletter() {
  const { rows } = await pool.query('SELECT id, email, digest FROM subscriptions WHERE id = $1', ['m1']); // READ:digest
  const subscription = rows[0];

  return (
    <main>
      <h1>Newsletter</h1>
      <p>We send it to <strong>{subscription.email}</strong>.</p>
      <p>Current frequency: <strong data-testid="digest">{subscription.digest}</strong></p>
      <form action={saveDigest}>
        <input type="hidden" name="id" value={subscription.id} />
        <select name="digest" defaultValue={subscription.digest} aria-label="Frequency">
          <option value="daily">daily</option>
          <option value="weekly">weekly</option>
          <option value="monthly">monthly</option>
        </select>{' '}
        <button>Save</button>
      </form>
    </main>
  );
}
