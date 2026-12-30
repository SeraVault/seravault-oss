/** Calls to the vault_* functions in the database. */
import type { SupabaseClient } from '@supabase/supabase-js';
import { Refused, Unavailable, type Server } from './vaultStore';

export type Rpc = <T = any>(name: string, args?: Record<string, unknown>) => Promise<T>;

/** Throws Refused when the answer is no, and Unavailable when asking again may help. */
export const makeRpc = (client: SupabaseClient): Rpc => async (name, args = {}) => {
  const { data, error, status } = await client.rpc(name, args);
  if (!error) return data;
  // vault_* functions use 429 for limits of their own, which waiting a moment will not lift.
  if (error.message === 'resource-exhausted') throw new Refused('resource-exhausted');
  if (!status || status >= 500 || [401, 408, 429].includes(status)) throw new Unavailable();
  throw new Refused(/^[a-z-]+$/.test(error.message) ? error.message : 'invalid-argument', error.message);
};

export const makeServer = (rpc: Rpc): Server => ({
  apply: (ops, batch) => rpc('vault_apply', { p_ops: ops, p_batch: batch }),
  pull: since => rpc('vault_pull', { p_since: since }),
  get: (coll, id) => rpc('vault_get', { p_coll: coll, p_id: id }),
});
