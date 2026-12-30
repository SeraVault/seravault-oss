/** Shared by all tests. */
import { createHmac } from 'node:crypto';

export const PASSWORD = 'Sign-in-Pass1!';
export const PASSPHRASE = 'Correct-Horse-Battery-9!';

export interface Account {
  uid: string;
  email: string;
  displayName: string;
}

/** Poll until `check` returns something truthy. */
export async function eventually<T>(check: () => Promise<T>, what: string, timeoutMs = 20_000): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 200));
  }
}

/** Every local Supabase signs its keys with this same published secret, so they open nothing else. */
export const localKey = (role: 'anon' | 'service_role') => {
  const part = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const body = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ iss: 'supabase-demo', role, exp: 1983812996 })}`;
  return `${body}.${createHmac('sha256', 'super-secret-jwt-token-with-at-least-32-characters-long').update(body).digest('base64url')}`;
};
