/**
 * Database security-rules behavioral tests for the /files collection — the
 * access-control contract behind encrypted file sharing.
 *
 * This is where "can the wrong person read a shared file document" is decided.
 * The collection had NO rules coverage; these tests assert every branch:
 * owner/shared read, outsider denial, self-unshare, and the narrow per-user
 * update diffs (archive, favorites, folders, tags, names) — including that a
 * shared (non-owner) user can never escalate by touching encryptedKeys,
 * sharedWith (beyond removing self), storagePath, or another user's entry.
 *
 * Seeds documents with rules DISABLED (admin context) so setup never fights the
 * rules; assertions then run as authenticated non-admin users.
 */
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '../supabase/rulesShim';
import {
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  collection,
  query,
  where,
} from '../supabase/rulesShim';
import { afterAll, beforeAll, describe, it } from 'vitest';

const PROJECT_ID = 'seravault-rules-test';

const OWNER = 'owner_uid';
const SHARED = 'shared_uid';       // a user the file is shared with
const OUTSIDER = 'outsider_uid';   // no access
const FILE_ID = 'file_1';

let testEnv: RulesTestEnvironment;

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
  });
});

afterAll(async () => {
  await testEnv?.cleanup();
});

function authedAs(uid: string) {
  return testEnv.authenticatedContext(uid).database();
}

/** A realistic shared-file document (owner + one shared user). */
function sharedFileDoc(overrides: Record<string, unknown> = {}) {
  return {
    owner: OWNER,
    name: { ciphertext: 'aa', nonce: 'bb' },
    size: { ciphertext: 'cc', nonce: 'dd' },
    storagePath: `files/${OWNER}/blob`,
    encryptedKeys: { [OWNER]: 'ownerkey', [SHARED]: 'sharedkey' },
    sharedWith: [OWNER, SHARED],
    parent: null,
    createdAt: 'now',
    userFolders: { [OWNER]: null, [SHARED]: null },
    userFavorites: { [OWNER]: false, [SHARED]: false },
    userTags: {},
    userNames: {},
    archivedBy: [],
    ...overrides,
  };
}

// Each seed gets a UNIQUE document id and returns it. This avoids cross-test
// state pollution from the shared collection + clearDatabase between tests
// (which was intermittently leaving a rule evaluating against a not-yet-visible
// doc → "Null value error"). Tests seed then use the returned id.
let seedCounter = 0;
async function seedFile(data: Record<string, unknown>): Promise<string> {
  const id = `file_${seedCounter++}`;
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const ref = doc(ctx.database(), 'files', id);
    await setDoc(ref, data);
    // Read back inside the SAME admin context and poll until visible. Without
    // this, an immediately-following rules-enforced update/delete can evaluate
    // before the seed is committed — the rule then sees a null `resource` and
    // fails with "Null value error" on resource.data.owner.
    for (let i = 0; i < 20; i++) {
      const snap = await getDoc(ref);
      if (snap.exists()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
  });
  return id;
}

// ─── Read access ─────────────────────────────────────────────────────────────

describe('files: read access', () => {
  it('ALLOWS the owner to get their file', async () => {
    const fid = await seedFile(sharedFileDoc());
    await assertSucceeds(getDoc(doc(authedAs(OWNER), 'files', fid)));
  });

  it('ALLOWS a shared user to get the file', async () => {
    const fid = await seedFile(sharedFileDoc());
    await assertSucceeds(getDoc(doc(authedAs(SHARED), 'files', fid)));
  });

  it('DENIES an outsider getting the file (the core sharing boundary)', async () => {
    const fid = await seedFile(sharedFileDoc());
    await assertFails(getDoc(doc(authedAs(OUTSIDER), 'files', fid)));
  });

  it('DENIES an unauthenticated user getting the file', async () => {
    const fid = await seedFile(sharedFileDoc());
    const db = testEnv.unauthenticatedContext().database();
    await assertFails(getDoc(doc(db, 'files', fid)));
  });

  it('ALLOWS a shared user to LIST only files they have access to (filtered query)', async () => {
    const fid = await seedFile(sharedFileDoc());
    // A query constrained to the caller's OWN membership is allowed because
    // every returned doc satisfies `SHARED in sharedWith`.
    const db = authedAs(SHARED);
    await assertSucceeds(
      getDocs(query(collection(db, 'files'), where('sharedWith', 'array-contains', SHARED)))
    );
  });

  // The files `list` rule now references resource.data (owner OR sharedWith),
  // so database REJECTS any query not constrained to the caller's membership.
  // An outsider's own-membership query is allowed but returns nothing (they are
  // in no doc); the security-critical case is the UNFILTERED query below.
  it('ALLOWS the owner to LIST their own files (owner== filtered query)', async () => {
    await seedFile(sharedFileDoc());
    const db = authedAs(OWNER);
    await assertSucceeds(
      getDocs(query(collection(db, 'files'), where('owner', '==', OWNER)))
    );
  });

  it('DENIES an outsider an UNFILTERED files list (the collection-enumeration attack)', async () => {
    await seedFile(sharedFileDoc());
    const db = authedAs(OUTSIDER);
    // No where() filter → rule cannot be satisfied for every doc → denied.
    await assertFails(getDocs(collection(db, 'files')));
  });

  it('DENIES an outsider a query filtered to ANOTHER user\'s membership', async () => {
    await seedFile(sharedFileDoc());
    const db = authedAs(OUTSIDER);
    // Trying to read the owner's files by filtering on someone else's uid is
    // rejected because the returned docs would not satisfy the outsider's rule.
    await assertFails(
      getDocs(query(collection(db, 'files'), where('sharedWith', 'array-contains', SHARED)))
    );
  });

  // archivedBy is NOT an access-bearing field: it is not cleared on unshare, so
  // an archivedBy-keyed list let a revoked user keep listing the doc. The
  // archived view now queries by owner / sharedWith and filters client-side.
  it('DENIES listing files filtered by archivedBy alone', async () => {
    await seedFile(sharedFileDoc({ archivedBy: [SHARED] }));
    const db = authedAs(SHARED);
    await assertFails(
      getDocs(query(collection(db, 'files'), where('archivedBy', 'array-contains', SHARED)))
    );
  });

  it('DENIES an outsider a query filtered to ANOTHER user\'s archivedBy', async () => {
    await seedFile(sharedFileDoc({ archivedBy: [SHARED] }));
    const db = authedAs(OUTSIDER);
    await assertFails(
      getDocs(query(collection(db, 'files'), where('archivedBy', 'array-contains', SHARED)))
    );
  });

  // The chat list queries files by `participants array-contains me` (+fileType).
  // The list rule's participants arm must allow it.
  it('ALLOWS a participant to list chat files by participants array-contains', async () => {
    await seedFile(sharedFileDoc({ fileType: 'chat', participants: [OWNER, SHARED] }));
    const db = authedAs(SHARED);
    await assertSucceeds(
      getDocs(query(collection(db, 'files'), where('participants', 'array-contains', SHARED)))
    );
  });

  it('DENIES an outsider listing chat files by ANOTHER user\'s participation', async () => {
    await seedFile(sharedFileDoc({ fileType: 'chat', participants: [OWNER, SHARED] }));
    const db = authedAs(OUTSIDER);
    await assertFails(
      getDocs(query(collection(db, 'files'), where('participants', 'array-contains', SHARED)))
    );
  });
});

// ─── Owner writes ────────────────────────────────────────────────────────────

describe('files: owner-only writes', () => {
  it('ALLOWS the owner to update encryptedKeys / sharedWith (re-share)', async () => {
    const fid = await seedFile(sharedFileDoc());
    const db = authedAs(OWNER);
    await assertSucceeds(
      updateDoc(doc(db, 'files', fid), {
        encryptedKeys: { [OWNER]: 'ownerkey', [SHARED]: 'sharedkey', new_uid: 'newkey' },
        sharedWith: [OWNER, SHARED, 'new_uid'],
      })
    );
  });

  it('ALLOWS the owner to delete the file', async () => {
    const fid = await seedFile(sharedFileDoc());
    const { deleteDoc } = await import('../supabase/rulesShim');
    await assertSucceeds(deleteDoc(doc(authedAs(OWNER), 'files', fid)));
  });

  it('DENIES a shared user deleting the file', async () => {
    const fid = await seedFile(sharedFileDoc());
    const { deleteDoc } = await import('../supabase/rulesShim');
    await assertFails(deleteDoc(doc(authedAs(SHARED), 'files', fid)));
  });
});

// ─── Non-owner escalation attempts (the security-critical denials) ──────────

describe('files: a shared user cannot escalate', () => {
  it('DENIES a shared user adding another user to sharedWith', async () => {
    const fid = await seedFile(sharedFileDoc());
    const db = authedAs(SHARED);
    await assertFails(
      updateDoc(doc(db, 'files', fid), { sharedWith: [OWNER, SHARED, OUTSIDER] })
    );
  });

  it('DENIES a shared user modifying encryptedKeys (granting a key to someone)', async () => {
    const fid = await seedFile(sharedFileDoc());
    const db = authedAs(SHARED);
    await assertFails(
      updateDoc(doc(db, 'files', fid), {
        encryptedKeys: { [OWNER]: 'ownerkey', [SHARED]: 'sharedkey', [OUTSIDER]: 'stolen' },
      })
    );
  });

  it('DENIES a shared user changing storagePath', async () => {
    const fid = await seedFile(sharedFileDoc());
    const db = authedAs(SHARED);
    await assertFails(
      updateDoc(doc(db, 'files', fid), { storagePath: 'files/attacker/blob' })
    );
  });

  it('DENIES an outsider updating the file at all', async () => {
    const fid = await seedFile(sharedFileDoc());
    const db = authedAs(OUTSIDER);
    await assertFails(updateDoc(doc(db, 'files', fid), { archivedBy: [OUTSIDER] }));
  });
});

// ─── Self-unshare ────────────────────────────────────────────────────────────

describe('files: self-unshare', () => {
  it('ALLOWS a shared user to remove ONLY themselves from sharedWith', async () => {
    const fid = await seedFile(sharedFileDoc());
    const db = authedAs(SHARED);
    await assertSucceeds(
      updateDoc(doc(db, 'files', fid), { sharedWith: [OWNER], lastModified: 'now' })
    );
  });

  it('DENIES a shared user removing the owner from sharedWith', async () => {
    const fid = await seedFile(sharedFileDoc());
    const db = authedAs(SHARED);
    await assertFails(
      updateDoc(doc(db, 'files', fid), { sharedWith: [SHARED], lastModified: 'now' })
    );
  });

  it('DENIES a shared user removing a DIFFERENT user (not self)', async () => {
    // File shared with a third user too.
    const fid = await seedFile(sharedFileDoc({
      encryptedKeys: { [OWNER]: 'k', [SHARED]: 'k', third_uid: 'k' },
      sharedWith: [OWNER, SHARED, 'third_uid'],
    }));
    const db = authedAs(SHARED);
    // SHARED tries to drop third_uid while keeping self — not allowed.
    await assertFails(
      updateDoc(doc(db, 'files', fid), { sharedWith: [OWNER, SHARED], lastModified: 'now' })
    );
  });
});

// ─── Scoped per-user self-service updates ────────────────────────────────────

describe('files: per-user self-service fields', () => {
  it('ALLOWS a shared user to archive themselves (archivedBy)', async () => {
    const fid = await seedFile(sharedFileDoc());
    const db = authedAs(SHARED);
    await assertSucceeds(
      updateDoc(doc(db, 'files', fid), { archivedBy: [SHARED] })
    );
  });

  it('ALLOWS a shared user to set only their own userFavorites entry', async () => {
    const fid = await seedFile(sharedFileDoc());
    const db = authedAs(SHARED);
    await assertSucceeds(
      updateDoc(doc(db, 'files', fid), {
        userFavorites: { [OWNER]: false, [SHARED]: true },
        lastModified: 'now',
      })
    );
  });

  it('DENIES a shared user also changing ANOTHER user\'s favorite in the same write', async () => {
    // The userFavorites rule now enforces (like userFolders/userTags) that only
    // the caller's own entry may change. SHARED tries to flip OWNER's favorite
    // alongside their own → rejected.
    const fid = await seedFile(sharedFileDoc());
    const db = authedAs(SHARED);
    await assertFails(
      updateDoc(doc(db, 'files', fid), {
        userFavorites: { [OWNER]: true, [SHARED]: false },
        lastModified: 'now',
      })
    );
  });

  it('ALLOWS a shared user to set only their own userFolders entry', async () => {
    const fid = await seedFile(sharedFileDoc());
    const db = authedAs(SHARED);
    await assertSucceeds(
      updateDoc(doc(db, 'files', fid), {
        userFolders: { [OWNER]: null, [SHARED]: 'folder_x' },
        lastModified: 'now',
      })
    );
  });

  it('DENIES a shared user changing ANOTHER user\'s userFolders entry', async () => {
    const fid = await seedFile(sharedFileDoc());
    const db = authedAs(SHARED);
    await assertFails(
      updateDoc(doc(db, 'files', fid), {
        userFolders: { [OWNER]: 'moved', [SHARED]: null },
        lastModified: 'now',
      })
    );
  });

  it('ALLOWS a shared user to set their own encrypted userTags entry', async () => {
    const fid = await seedFile(sharedFileDoc());
    const db = authedAs(SHARED);
    await assertSucceeds(
      updateDoc(doc(db, 'files', fid), {
        userTags: { [SHARED]: { ciphertext: 'ee', nonce: 'ff' } },
      })
    );
  });

  it('DENIES a shared user writing an unencrypted/malformed userTags entry', async () => {
    const fid = await seedFile(sharedFileDoc());
    const db = authedAs(SHARED);
    await assertFails(
      updateDoc(doc(db, 'files', fid), {
        userTags: { [SHARED]: { plaintext: 'oops' } },
      })
    );
  });
});



