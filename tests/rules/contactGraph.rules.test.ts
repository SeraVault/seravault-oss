/**
 * Database security-rules tests for the contact graph and the remaining
 * list-rule tightening (December 2026 audit):
 *
 *  - an 'accepted' contact cannot be minted unilaterally (needs the other
 *    party's contactRequests doc);
 *  - a block can only be lifted by the user who placed it;
 *  - a request's SENDER cannot record its acceptance;
 *  - a revoked user cannot keep listing a file through archivedBy;
 *  - template collections cannot be enumerated.
 */
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '../supabase/rulesShim';
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
  query,
  setDoc,
  updateDoc,
  where,
} from '../supabase/rulesShim';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';

const ALICE = 'aliceUid';
const BOB = 'bobUid';
const CONTACT_ID = `${ALICE}_${BOB}`; // aliceUid < bobUid

let testEnv: RulesTestEnvironment;

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: 'seravault-rules-test',
  });
});
afterAll(async () => { await testEnv?.cleanup(); });
beforeEach(async () => { await testEnv.clearDatabase(); });

const as = (uid: string) => testEnv.authenticatedContext(uid, { email: `${uid}@example.com` }).database();

async function seed(path: string, id: string, data: Record<string, unknown>) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.database(), path, id), data);
  });
}

function contact(extra: Record<string, unknown> = {}) {
  return {
    userId1: ALICE,
    userId2: BOB,
    user1Email: 'a@example.com',
    user2Email: 'b@example.com',
    user1DisplayName: 'Alice',
    user2DisplayName: 'Bob',
    status: 'accepted',
    initiatorUserId: ALICE,
    createdAt: new Date(),
    lastInteractionAt: new Date(),
    ...extra,
  };
}

describe('contacts: accepted contacts require the other party’s request', () => {
  it('DENIES minting an accepted contact with no request', async () => {
    await assertFails(setDoc(doc(as(ALICE), 'contacts', CONTACT_ID), contact()));
  });

  it('DENIES using a request the caller sent themselves as proof', async () => {
    await seed('contactRequests', 'r1', { fromUserId: ALICE, toUserId: BOB, status: 'pending' });
    await assertFails(
      setDoc(doc(as(ALICE), 'contacts', CONTACT_ID), contact({ sourceRequestId: 'r1' }))
    );
  });

  it('ALLOWS the recipient of a request to create the accepted contact', async () => {
    await seed('contactRequests', 'r1', { fromUserId: ALICE, toUserId: BOB, status: 'pending' });
    await assertSucceeds(
      setDoc(doc(as(BOB), 'contacts', CONTACT_ID), contact({ sourceRequestId: 'r1' }))
    );
  });

  it('DENIES a doc whose userIds do not match its ID', async () => {
    await seed('contactRequests', 'r1', { fromUserId: ALICE, toUserId: BOB, status: 'pending' });
    await assertFails(
      setDoc(doc(as(BOB), 'contacts', CONTACT_ID), contact({ sourceRequestId: 'r1', userId1: 'aaaOther' }))
    );
  });

  it('ALLOWS blocking a stranger without any request', async () => {
    await assertSucceeds(
      setDoc(doc(as(BOB), 'contacts', CONTACT_ID),
        contact({ status: 'blocked', blockedAt: new Date(), blockedByUserId: BOB, initiatorUserId: BOB }))
    );
  });
});

describe('contacts: a block belongs to the blocker', () => {
  beforeEach(async () => {
    await seed('contacts', CONTACT_ID,
      contact({ status: 'blocked', blockedAt: new Date(), blockedByUserId: BOB }));
  });

  it('DENIES the blocked party flipping the block to accepted', async () => {
    await assertFails(updateDoc(doc(as(ALICE), 'contacts', CONTACT_ID), { status: 'accepted' }));
  });
  it('DENIES the blocked party deleting the block', async () => {
    await assertFails(deleteDoc(doc(as(ALICE), 'contacts', CONTACT_ID)));
  });
  it('DENIES even the blocker turning a block into an accepted contact', async () => {
    await assertFails(updateDoc(doc(as(BOB), 'contacts', CONTACT_ID), { status: 'accepted' }));
  });
  it('ALLOWS the blocker to unblock (delete)', async () => {
    await assertSucceeds(deleteDoc(doc(as(BOB), 'contacts', CONTACT_ID)));
  });
});

describe('contacts: existing accepted contacts keep working', () => {
  beforeEach(async () => { await seed('contacts', CONTACT_ID, contact()); });

  it('ALLOWS a participant to bump lastInteractionAt', async () => {
    await assertSucceeds(
      updateDoc(doc(as(ALICE), 'contacts', CONTACT_ID), { lastInteractionAt: new Date() })
    );
  });
  it('ALLOWS a participant to block', async () => {
    await assertSucceeds(
      updateDoc(doc(as(ALICE), 'contacts', CONTACT_ID),
        { status: 'blocked', blockedAt: new Date(), blockedByUserId: ALICE })
    );
  });
  it('ALLOWS a participant to remove the contact', async () => {
    await assertSucceeds(deleteDoc(doc(as(BOB), 'contacts', CONTACT_ID)));
  });
});

describe('requests/invitations: the sender cannot accept on the recipient’s behalf', () => {
  for (const coll of ['contactRequests', 'userInvitations']) {
    it(`${coll}: DENIES sender writing status accepted + acceptedByUserId`, async () => {
      await seed(coll, 'x1', { fromUserId: ALICE, toEmail: 'victim@example.com', status: 'pending' });
      await assertFails(
        updateDoc(doc(as(ALICE), coll, 'x1'), { status: 'accepted', acceptedByUserId: BOB })
      );
    });
    it(`${coll}: DENIES sender re-addressing a request`, async () => {
      await seed(coll, 'x1', { fromUserId: ALICE, toUserId: BOB, status: 'pending' });
      await assertFails(updateDoc(doc(as(ALICE), coll, 'x1'), { toUserId: 'someone_else' }));
    });
    it(`${coll}: DENIES creating an already-accepted request`, async () => {
      await assertFails(
        setDoc(doc(as(ALICE), coll, 'x2'), { fromUserId: ALICE, toUserId: BOB, status: 'accepted' })
      );
    });
    it(`${coll}: ALLOWS sender to create pending, edit the message, and delete`, async () => {
      const ref = doc(as(ALICE), coll, 'x3');
      await assertSucceeds(setDoc(ref, { fromUserId: ALICE, toUserId: BOB, status: 'pending' }));
      await assertSucceeds(updateDoc(ref, { message: 'hi', status: 'cancelled' }));
      await assertSucceeds(deleteDoc(ref));
    });
  }
});

describe('contactRequests: sender address is stamped by the server', () => {
  it('DENIES the sender changing fromUserEmail after creation', async () => {
    await seed('contactRequests', 'x4', {
      fromUserId: ALICE, fromUserEmail: 'alice@example.com', toUserId: BOB, status: 'pending',
    });
    await assertFails(
      updateDoc(doc(as(ALICE), 'contactRequests', 'x4'), { fromUserEmail: 'ceo@example.com' })
    );
  });
});

describe('files: archivedBy no longer grants list access', () => {
  beforeEach(async () => {
    // BOB archived this file while it was shared with him, then was unshared.
    await seed('files', 'f_revoked', {
      owner: ALICE, sharedWith: [ALICE], archivedBy: [BOB], name: 'n', size: 1,
      storagePath: `files/${ALICE}/blob`, encryptedKeys: { [ALICE]: 'k' },
    });
    await seed('files', 'f_shared', {
      owner: ALICE, sharedWith: [ALICE, BOB], archivedBy: [BOB], name: 'n', size: 1,
      storagePath: `files/${ALICE}/blob2`, encryptedKeys: { [ALICE]: 'k', [BOB]: 'k' },
    });
  });

  it('DENIES a revoked user listing by archivedBy', async () => {
    await assertFails(
      getDocs(query(collection(as(BOB), 'files'), where('archivedBy', 'array-contains', BOB)))
    );
  });
  it('ALLOWS listing by sharedWith / owner (the archived view’s new queries)', async () => {
    await assertSucceeds(
      getDocs(query(collection(as(BOB), 'files'), where('sharedWith', 'array-contains', BOB)))
    );
    await assertSucceeds(
      getDocs(query(collection(as(ALICE), 'files'), where('owner', '==', ALICE)))
    );
  });
});

describe('templates: collections cannot be enumerated', () => {
  it('formTemplates: DENIES unfiltered list, ALLOWS author== query', async () => {
    await seed('formTemplates', 't1', { author: ALICE, isPublic: false, name: 'private' });
    await assertFails(getDocs(collection(as(BOB), 'formTemplates')));
    await assertSucceeds(
      getDocs(query(collection(as(ALICE), 'formTemplates'), where('author', '==', ALICE)))
    );
  });
  it('customTemplates: DENIES unfiltered list, ALLOWS userId== query', async () => {
    await seed('customTemplates', 't1', { userId: ALICE, isPublic: false, name: 'private' });
    await assertFails(getDocs(query(collection(as(BOB), 'customTemplates'), limit(50))));
    await assertSucceeds(
      getDocs(query(collection(as(ALICE), 'customTemplates'), where('userId', '==', ALICE), limit(50)))
    );
  });
});
