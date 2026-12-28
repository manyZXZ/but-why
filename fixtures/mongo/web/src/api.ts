export const from = (name: string, otherwise: string): string => new URLSearchParams(location.search).get(name) ?? otherwise;

export async function get<Answer>(path: string): Promise<Answer> {
  return (await fetch(`/api/${path}`)).json();
}

export async function post(path: string, body: object = {}): Promise<void> {
  await fetch(`/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}
