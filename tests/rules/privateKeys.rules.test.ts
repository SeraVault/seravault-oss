/**
 * Database security-rules behavioral tests for the private key material
 * subcollection: /users/{uid}/private/{doc}.
 *
 * Asserts the access-control fix that moves encryptedPrivateKey / biometricKeys /
 * biometricKey out of the shared-readable /users/{uid} parent doc into an
 * owner-only subcollection. The parent doc stays gettable by any authenticated
 * user (sharing needs publicKey/email/displayName), but the private subcollection
 * must NEVER be readable or writable by anyone but the owner.
 */
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '../supabase/rulesShim';
import { doc, getDoc, getDocs, setDoc, collection, query, where } from '../supabase/rulesShim';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';

const PROJECT_ID = 'seravault-rules-test';

const OWNER = 'owner_uid';
const ATTACKER = 'attacker_uid';

let testEnv: RulesTestEnvironment;

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
  });
});

afterAll(async () => {
  await testEnv?.cleanup();
});

beforeEach(async () => {
  await testEnv.clearDatabase();
});

function authedAs(uid: string, email?: string) {
  return testEnv.authenticatedContext(uid, email ? { email } : undefined).database();
}

/** Seed docs bypassing rules. */
async function seed(path: string[], data: Record<string, unknown>) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.database(), path[0], ...path.slice(1)), data);
  });
}

const KEY_MATERIAL = {
  encryptedPrivateKey: { ciphertext: 'aa', salt: 'bb', nonce: 'cc' },
  biometricKeys: { credA: { encryptedKey: 'dd', iv: 'ee', version: 'prf-v2' } },
  biometricKey: { encryptedKey: 'dd', iv: 'ee', version: 'prf-v2', credentialId: 'credA' },
};

describe('users/{uid}/private/keys — owner-only key material', () => {
  it('ALLOWS the owner to read their own private keys doc', async () => {
    await seed(['users', OWNER, 'private', 'keys'], KEY_MATERIAL);
    const db = authedAs(OWNER);
    await assertSucceeds(getDoc(doc(db, 'users', OWNER, 'private', 'keys')));
  });

  it('ALLOWS the owner to write their own private keys doc', async () => {
    const db = authedAs(OWNER);
    await assertSucceeds(
      setDoc(doc(db, 'users', OWNER, 'private', 'keys'), KEY_MATERIAL)
    );
  });

  it('DENIES another authenticated user reading the private keys doc (the fix)', async () => {
    await seed(['users', OWNER, 'private', 'keys'], KEY_MATERIAL);
    const db = authedAs(ATTACKER);
    await assertFails(getDoc(doc(db, 'users', OWNER, 'private', 'keys')));
  });

  it('DENIES another authenticated user writing the private keys doc', async () => {
    const db = authedAs(ATTACKER);
    await assertFails(
      setDoc(doc(db, 'users', OWNER, 'private', 'keys'), KEY_MATERIAL)
    );
  });

  it('DENIES an unauthenticated user reading the private keys doc', async () => {
    await seed(['users', OWNER, 'private', 'keys'], KEY_MATERIAL);
    const db = testEnv.unauthenticatedContext().database();
    await assertFails(getDoc(doc(db, 'users', OWNER, 'private', 'keys')));
  });
});

describe('users/{uid} — parent profile doc is owner-only (email-harvest lockdown)', () => {
  const seedOwner = () =>
    seed(['users', OWNER], {
      email: 'owner@example.com',
      displayName: 'Owner',
      publicKey: 'deadbeef',
    });

  it('ALLOWS the owner to get their own profile', async () => {
    await seedOwner();
    const db = authedAs(OWNER);
    await assertSucceeds(getDoc(doc(db, 'users', OWNER)));
  });

  it('DENIES another authenticated user getting the parent profile (was the email-leak vector)', async () => {
    await seedOwner();
    const db = authedAs(ATTACKER);
    await assertFails(getDoc(doc(db, 'users', OWNER)));
  });

  it('DENIES listing the users collection (mass email harvest)', async () => {
    await seedOwner();
    await seed(['users', ATTACKER], { email: 'attacker@example.com', displayName: 'A' });
    const db = authedAs(ATTACKER);
    // Even an unfiltered list must be rejected outright.
    await assertFails(getDocs(collection(db, 'users')));
  });

  it('DENIES a single-email filtered list too (rules cannot trust client where clauses)', async () => {
    await seedOwner();
    const db = authedAs(ATTACKER);
    await assertFails(
      getDocs(query(collection(db, 'users'), where('email', '==', 'owner@example.com')))
    );
  });
});
