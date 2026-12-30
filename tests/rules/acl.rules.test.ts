/**
 * Database security-rules tests for the v1.1.0 ACL model — read / write / full
 * control on shared files and folders, plus ownership transfer.
 *
 * The permission matrix under test:
 *   read  → decrypt only; cannot edit content, re-share, delete, or transfer
 *   write → edit content/metadata; cannot re-share, delete, or transfer
 *   full  → re-share (read/write only, one recipient/write); cannot mint 'full',
 *           delete, change owner, or touch owner/self permission
 *   owner → everything, incl. delete, granting any level, and ownership transfer
 *
 * Grandfathering: a shared user with NO permissions entry is treated as 'read'.
 *
 * Seeds run with rules DISABLED (admin context); assertions run as authed
 * non-admin users.
 */
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '../supabase/rulesShim';
import { doc, getDoc, setDoc, updateDoc, deleteDoc } from '../supabase/rulesShim';
import { afterAll, beforeAll, describe, it } from 'vitest';

const PROJECT_ID = 'seravault-rules-test';

const OWNER = 'owner_uid';
const READER = 'reader_uid';   // permissions: read
const WRITER = 'writer_uid';   // permissions: write
const FULL = 'full_uid';       // permissions: full
const OTHER = 'other_uid';     // a target to (re)share with
const OUTSIDER = 'outsider_uid';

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

let seedCounter = 0;
async function seed(collection: string, data: Record<string, unknown>): Promise<string> {
  const id = `${collection}_${seedCounter++}`;
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const ref = doc(ctx.database(), collection, id);
    await setDoc(ref, data);
    for (let i = 0; i < 20; i++) {
      const snap = await getDoc(ref);
      if (snap.exists()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
  });
  return id;
}

/** A shared file with one user at each permission level. */
function aclFileDoc(overrides: Record<string, unknown> = {}) {
  return {
    owner: OWNER,
    name: { ciphertext: 'aa', nonce: 'bb' },
    size: { ciphertext: 'cc', nonce: 'dd' },
    storagePath: `files/${OWNER}/blob`,
    encryptedKeys: { [OWNER]: 'k', [READER]: 'k', [WRITER]: 'k', [FULL]: 'k' },
    sharedWith: [OWNER, READER, WRITER, FULL],
    permissions: { [READER]: 'read', [WRITER]: 'write', [FULL]: 'full' },
    parent: null,
    createdAt: 'now',
    userFolders: {}, userFavorites: {}, userTags: {}, userNames: {}, archivedBy: [],
    ...overrides,
  };
}

function aclFolderDoc(overrides: Record<string, unknown> = {}) {
  return {
    owner: OWNER,
    name: { ciphertext: 'aa', nonce: 'bb' },
    encryptedKeys: { [OWNER]: 'k', [READER]: 'k', [WRITER]: 'k', [FULL]: 'k' },
    sharedWith: [OWNER, READER, WRITER, FULL],
    permissions: { [READER]: 'read', [WRITER]: 'write', [FULL]: 'full' },
    parent: null,
    createdAt: 'now',
    userFolders: {},
    ...overrides,
  };
}

// ─── Content edits: write+ only ──────────────────────────────────────────────

describe('ACL files: content edits require write+', () => {
  it('ALLOWS a write user to edit content/metadata', async () => {
    const id = await seed('files', aclFileDoc());
    await assertSucceeds(updateDoc(doc(authedAs(WRITER), 'files', id), {
      name: { ciphertext: 'zz', nonce: 'yy' }, lastModified: 'now2',
    }));
  });

  it('ALLOWS a full user to edit content/metadata', async () => {
    const id = await seed('files', aclFileDoc());
    await assertSucceeds(updateDoc(doc(authedAs(FULL), 'files', id), {
      name: { ciphertext: 'zz', nonce: 'yy' }, lastModified: 'now2',
    }));
  });

  it('DENIES a read user editing content', async () => {
    const id = await seed('files', aclFileDoc());
    await assertFails(updateDoc(doc(authedAs(READER), 'files', id), {
      name: { ciphertext: 'zz', nonce: 'yy' }, lastModified: 'now2',
    }));
  });

  it('DENIES a grandfathered user (no permissions entry) editing content — defaults to read', async () => {
    const id = await seed('files', aclFileDoc({
      sharedWith: [OWNER, OTHER], permissions: {},
      encryptedKeys: { [OWNER]: 'k', [OTHER]: 'k' },
    }));
    await assertFails(updateDoc(doc(authedAs(OTHER), 'files', id), {
      name: { ciphertext: 'zz', nonce: 'yy' }, lastModified: 'now2',
    }));
  });

  it('DENIES a write user modifying sharing fields via the content clause', async () => {
    const id = await seed('files', aclFileDoc());
    await assertFails(updateDoc(doc(authedAs(WRITER), 'files', id), {
      sharedWith: [OWNER, READER, WRITER, FULL, OTHER],
    }));
  });

  it('DENIES a write user changing owner', async () => {
    const id = await seed('files', aclFileDoc());
    await assertFails(updateDoc(doc(authedAs(WRITER), 'files', id), { owner: WRITER }));
  });
});

// ─── Re-share: full only, read/write only, one at a time ─────────────────────

describe('ACL files: full-control re-share is read-only; owner sets write/full', () => {
  it('ALLOWS a full user to add a new recipient (read-only, no permissions change)', async () => {
    const id = await seed('files', aclFileDoc());
    await assertSucceeds(updateDoc(doc(authedAs(FULL), 'files', id), {
      sharedWith: [OWNER, READER, WRITER, FULL, OTHER],
      encryptedKeys: { [OWNER]: 'k', [READER]: 'k', [WRITER]: 'k', [FULL]: 'k', [OTHER]: 'k' },
      lastModified: 'now2',
    }));
  });

  it('DENIES a full user modifying the permissions map at all (even to read)', async () => {
    const id = await seed('files', aclFileDoc());
    await assertFails(updateDoc(doc(authedAs(FULL), 'files', id), {
      sharedWith: [OWNER, READER, WRITER, FULL, OTHER],
      encryptedKeys: { [OWNER]: 'k', [READER]: 'k', [WRITER]: 'k', [FULL]: 'k', [OTHER]: 'k' },
      permissions: { [READER]: 'read', [WRITER]: 'write', [FULL]: 'full', [OTHER]: 'read' },
    }));
  });

  it('DENIES a full user granting full (permissions change blocked)', async () => {
    const id = await seed('files', aclFileDoc());
    await assertFails(updateDoc(doc(authedAs(FULL), 'files', id), {
      permissions: { [READER]: 'read', [WRITER]: 'write', [FULL]: 'full', [OTHER]: 'full' },
    }));
  });

  it('DENIES a full user removing the owner from sharedWith while re-sharing', async () => {
    const id = await seed('files', aclFileDoc());
    await assertFails(updateDoc(doc(authedAs(FULL), 'files', id), {
      sharedWith: [READER, WRITER, FULL, OTHER],  // owner dropped
      encryptedKeys: { [READER]: 'k', [WRITER]: 'k', [FULL]: 'k', [OTHER]: 'k' },
      lastModified: 'now2',
    }));
  });

  it('DENIES a write user re-sharing', async () => {
    const id = await seed('files', aclFileDoc());
    await assertFails(updateDoc(doc(authedAs(WRITER), 'files', id), {
      sharedWith: [OWNER, READER, WRITER, FULL, OTHER],
      encryptedKeys: { [OWNER]: 'k', [READER]: 'k', [WRITER]: 'k', [FULL]: 'k', [OTHER]: 'k' },
      lastModified: 'now2',
    }));
  });

  it('DENIES a full user changing owner (no transfer for non-owner)', async () => {
    const id = await seed('files', aclFileDoc());
    await assertFails(updateDoc(doc(authedAs(FULL), 'files', id), { owner: FULL }));
  });

  it('ALLOWS the owner to grant write to a user', async () => {
    const id = await seed('files', aclFileDoc());
    await assertSucceeds(updateDoc(doc(authedAs(OWNER), 'files', id), {
      permissions: { [READER]: 'write', [WRITER]: 'write', [FULL]: 'full' },
    }));
  });
});

// ─── Delete: owner only ──────────────────────────────────────────────────────

describe('ACL files: delete is owner-only', () => {
  it('ALLOWS the owner to delete', async () => {
    const id = await seed('files', aclFileDoc());
    await assertSucceeds(deleteDoc(doc(authedAs(OWNER), 'files', id)));
  });
  it('DENIES a full user deleting', async () => {
    const id = await seed('files', aclFileDoc());
    await assertFails(deleteDoc(doc(authedAs(FULL), 'files', id)));
  });
  it('DENIES a write user deleting', async () => {
    const id = await seed('files', aclFileDoc());
    await assertFails(deleteDoc(doc(authedAs(WRITER), 'files', id)));
  });
});

// ─── Ownership transfer: owner only ──────────────────────────────────────────

describe('ACL files: ownership transfer', () => {
  it('ALLOWS the owner to transfer ownership to a shared user', async () => {
    const id = await seed('files', aclFileDoc());
    await assertSucceeds(updateDoc(doc(authedAs(OWNER), 'files', id), {
      owner: FULL,
      // old owner keeps access with full level
      permissions: { [READER]: 'read', [WRITER]: 'write', [FULL]: 'full', [OWNER]: 'full' },
    }));
  });
  it('DENIES a non-owner transferring ownership', async () => {
    const id = await seed('files', aclFileDoc());
    await assertFails(updateDoc(doc(authedAs(FULL), 'files', id), { owner: FULL }));
  });
});

// ─── Owner can still grant full ──────────────────────────────────────────────

describe('ACL files: owner can grant any level', () => {
  it('ALLOWS the owner to grant full to a user', async () => {
    const id = await seed('files', aclFileDoc());
    await assertSucceeds(updateDoc(doc(authedAs(OWNER), 'files', id), {
      permissions: { [READER]: 'full', [WRITER]: 'write', [FULL]: 'full' },
    }));
  });
});

// ─── Self-service still works for ALL levels (incl. read) ────────────────────

describe('ACL files: personal view-state works for read users', () => {
  it('ALLOWS a read user to archive themselves', async () => {
    const id = await seed('files', aclFileDoc());
    await assertSucceeds(updateDoc(doc(authedAs(READER), 'files', id), {
      archivedBy: [READER],
    }));
  });
  it('ALLOWS a read user to set their own favorite', async () => {
    const id = await seed('files', aclFileDoc());
    await assertSucceeds(updateDoc(doc(authedAs(READER), 'files', id), {
      userFavorites: { [READER]: true }, lastModified: 'now2',
    }));
  });
  it('ALLOWS a read user to unshare themselves', async () => {
    const id = await seed('files', aclFileDoc());
    await assertSucceeds(updateDoc(doc(authedAs(READER), 'files', id), {
      sharedWith: [OWNER, WRITER, FULL], lastModified: 'now2',
    }));
  });

  it('ALLOWS a shared user to self-unshare AND drop their own wrapped key', async () => {
    const id = await seed('files', aclFileDoc());
    await assertSucceeds(updateDoc(doc(authedAs(READER), 'files', id), {
      sharedWith: [OWNER, WRITER, FULL],
      encryptedKeys: { [OWNER]: 'k', [WRITER]: 'k', [FULL]: 'k' }, // READER's key removed
      lastModified: 'now2',
    }));
  });

  it('DENIES a self-unsharer removing ANOTHER user\'s key', async () => {
    const id = await seed('files', aclFileDoc());
    await assertFails(updateDoc(doc(authedAs(READER), 'files', id), {
      sharedWith: [OWNER, WRITER, FULL],
      encryptedKeys: { [OWNER]: 'k', [FULL]: 'k' }, // dropped WRITER's key too — not allowed
      lastModified: 'now2',
    }));
  });

  it('DENIES a self-unsharer tampering with another user\'s key value', async () => {
    const id = await seed('files', aclFileDoc());
    await assertFails(updateDoc(doc(authedAs(READER), 'files', id), {
      sharedWith: [OWNER, WRITER, FULL],
      encryptedKeys: { [OWNER]: 'k', [WRITER]: 'TAMPERED', [FULL]: 'k' },
      lastModified: 'now2',
    }));
  });

  it('DENIES removing the OWNER from sharedWith via self-unshare', async () => {
    const id = await seed('files', aclFileDoc());
    await assertFails(updateDoc(doc(authedAs(READER), 'files', id), {
      sharedWith: [WRITER, FULL], // owner dropped — not allowed
      lastModified: 'now2',
    }));
  });
});

// ─── Folders mirror the same model ───────────────────────────────────────────

describe('ACL folders', () => {
  it('ALLOWS a write user to edit the folder name', async () => {
    const id = await seed('folders', aclFolderDoc());
    await assertSucceeds(updateDoc(doc(authedAs(WRITER), 'folders', id), {
      name: { ciphertext: 'zz', nonce: 'yy' }, lastModified: 'now2',
    }));
  });
  it('DENIES a read user editing the folder name', async () => {
    const id = await seed('folders', aclFolderDoc());
    await assertFails(updateDoc(doc(authedAs(READER), 'folders', id), {
      name: { ciphertext: 'zz', nonce: 'yy' }, lastModified: 'now2',
    }));
  });
  it('ALLOWS a full user to re-share a folder (read-only, no permissions change)', async () => {
    const id = await seed('folders', aclFolderDoc());
    await assertSucceeds(updateDoc(doc(authedAs(FULL), 'folders', id), {
      sharedWith: [OWNER, READER, WRITER, FULL, OTHER],
      encryptedKeys: { [OWNER]: 'k', [READER]: 'k', [WRITER]: 'k', [FULL]: 'k', [OTHER]: 'k' },
      lastModified: 'now2',
    }));
  });
  it('DENIES a full user changing folder permissions', async () => {
    const id = await seed('folders', aclFolderDoc());
    await assertFails(updateDoc(doc(authedAs(FULL), 'folders', id), {
      permissions: { [READER]: 'read', [WRITER]: 'write', [FULL]: 'full', [OTHER]: 'full' },
    }));
  });
  it('DENIES a full user deleting a folder', async () => {
    const id = await seed('folders', aclFolderDoc());
    await assertFails(deleteDoc(doc(authedAs(FULL), 'folders', id)));
  });
  it('ALLOWS the owner to transfer folder ownership', async () => {
    const id = await seed('folders', aclFolderDoc());
    await assertSucceeds(updateDoc(doc(authedAs(OWNER), 'folders', id), {
      owner: FULL,
      permissions: { [READER]: 'read', [WRITER]: 'write', [FULL]: 'full', [OWNER]: 'full' },
    }));
  });
});

// ─── Outsider still fully denied ─────────────────────────────────────────────

describe('ACL: outsiders remain denied', () => {
  it('DENIES an outsider editing', async () => {
    const id = await seed('files', aclFileDoc());
    await assertFails(updateDoc(doc(authedAs(OUTSIDER), 'files', id), {
      name: { ciphertext: 'zz', nonce: 'yy' }, lastModified: 'now2',
    }));
  });
  it('DENIES an outsider re-sharing', async () => {
    const id = await seed('files', aclFileDoc());
    await assertFails(updateDoc(doc(authedAs(OUTSIDER), 'files', id), {
      sharedWith: [OWNER, READER, WRITER, FULL, OUTSIDER],
      permissions: { [READER]: 'read', [WRITER]: 'write', [FULL]: 'full', [OUTSIDER]: 'read' },
    }));
  });
});

// ─── Chat leave: hygiene — a leaver drops their OWN wrapped key (v1.1.0) ──────

const MEMBER = 'member_uid'; // a second, non-owner chat participant

/** A group chat with owner + two members, each holding a wrapped conversation key. */
function chatDoc(overrides: Record<string, unknown> = {}) {
  return {
    owner: OWNER,
    fileType: 'chat',
    type: 'group',
    name: { ciphertext: 'aa', nonce: 'bb' },
    size: { ciphertext: 'cc', nonce: 'dd' },
    createdAt: 'now',
    createdBy: OWNER,
    participants: [OWNER, MEMBER, OTHER],
    sharedWith: [OWNER, MEMBER, OTHER],
    encryptedKeys: { [OWNER]: 'k', [MEMBER]: 'k', [OTHER]: 'k' },
    ...overrides,
  };
}

describe('chat leave: leaver removes their own key, not others', () => {
  it('ALLOWS a member to leave and drop their OWN encryptedKeys entry', async () => {
    const id = await seed('files', chatDoc());
    await assertSucceeds(updateDoc(doc(authedAs(MEMBER), 'files', id), {
      participants: [OWNER, OTHER],
      sharedWith: [OWNER, OTHER],
      encryptedKeys: { [OWNER]: 'k', [OTHER]: 'k' }, // MEMBER's key removed
    }));
  });

  it('ALLOWS a member to leave WITHOUT removing their key (backward compatible)', async () => {
    const id = await seed('files', chatDoc());
    await assertSucceeds(updateDoc(doc(authedAs(MEMBER), 'files', id), {
      participants: [OWNER, OTHER],
      sharedWith: [OWNER, OTHER],
    }));
  });

  it('DENIES a leaver removing ANOTHER participant\'s key', async () => {
    const id = await seed('files', chatDoc());
    await assertFails(updateDoc(doc(authedAs(MEMBER), 'files', id), {
      participants: [OWNER, OTHER],
      sharedWith: [OWNER, OTHER],
      encryptedKeys: { [OWNER]: 'k' }, // dropped OTHER's key too — not allowed
    }));
  });

  it('DENIES a leaver tampering with another participant\'s key value', async () => {
    const id = await seed('files', chatDoc());
    await assertFails(updateDoc(doc(authedAs(MEMBER), 'files', id), {
      participants: [OWNER, OTHER],
      sharedWith: [OWNER, OTHER],
      encryptedKeys: { [OWNER]: 'k', [OTHER]: 'TAMPERED' },
    }));
  });

  it('DENIES a non-participant altering the chat via the leave path', async () => {
    const id = await seed('files', chatDoc());
    await assertFails(updateDoc(doc(authedAs(OUTSIDER), 'files', id), {
      participants: [OWNER, MEMBER],
      sharedWith: [OWNER, MEMBER],
      encryptedKeys: { [OWNER]: 'k', [MEMBER]: 'k' },
    }));
  });
});
