/**
 * Database security-rules behavioral tests for the contact-request /
 * invitation acceptance flow.
 *
 * These assert the authorization changes made to close the "any authenticated
 * user can accept an invitation addressed to someone else" (contact-spoofing)
 * vulnerability.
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
  setDoc,
  updateDoc,
  serverTimestamp,
} from '../supabase/rulesShim';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';

const PROJECT_ID = 'seravault-rules-test';

const INVITER = 'inviter_uid';
const RECIPIENT = 'recipient_uid';
const ATTACKER = 'attacker_uid';

const RECIPIENT_EMAIL = 'recipient@example.com';
const ATTACKER_EMAIL = 'attacker@example.com';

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

/** Auth context helpers with an email claim (the rules read request.auth.token.email). */
function authedAs(uid: string, email?: string) {
  return testEnv.authenticatedContext(uid, email ? { email } : undefined).database();
}

/** Seed a contactRequests doc bypassing rules. */
async function seedRequest(id: string, data: Record<string, unknown>) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.database(), 'contactRequests', id), data);
  });
}

describe('contactRequests: email-invitation acceptance authorization', () => {
  const REQ_ID = 'req_email_invite';

  const emailInvite = {
    fromUserId: INVITER,
    toUserId: null,
    toEmail: RECIPIENT_EMAIL,
    status: 'pending',
    isInvitation: true,
  };

  const acceptPatch = {
    status: 'accepted',
    acceptedAt: serverTimestamp(),
    acceptedByUserId: RECIPIENT,
  };

  it('ALLOWS the intended email recipient to accept (email matches toEmail)', async () => {
    await seedRequest(REQ_ID, emailInvite);
    const db = authedAs(RECIPIENT, RECIPIENT_EMAIL);
    await assertSucceeds(updateDoc(doc(db, 'contactRequests', REQ_ID), acceptPatch));
  });

  it('DENIES a third party accepting an invitation addressed to someone else (the fixed hijack)', async () => {
    await seedRequest(REQ_ID, emailInvite);
    // Attacker is authenticated with their OWN email, which does not match toEmail.
    const db = authedAs(ATTACKER, ATTACKER_EMAIL);
    await assertFails(
      updateDoc(doc(db, 'contactRequests', REQ_ID), {
        status: 'accepted',
        acceptedAt: serverTimestamp(),
        acceptedByUserId: ATTACKER,
      })
    );
  });

  it('DENIES an authenticated user with NO email claim from accepting', async () => {
    await seedRequest(REQ_ID, emailInvite);
    const db = authedAs(ATTACKER); // no email in token
    await assertFails(updateDoc(doc(db, 'contactRequests', REQ_ID), acceptPatch));
  });

  it('DENIES the email recipient overwriting non-acceptance fields (no full-document overwrite)', async () => {
    await seedRequest(REQ_ID, emailInvite);
    const db = authedAs(RECIPIENT, RECIPIENT_EMAIL);
    await assertFails(
      updateDoc(doc(db, 'contactRequests', REQ_ID), {
        status: 'accepted',
        acceptedByUserId: RECIPIENT,
        fromUserId: ATTACKER, // attempting to rewrite ownership
      })
    );
  });

  it('DENIES setting acceptedByUserId to a different uid than the caller', async () => {
    await seedRequest(REQ_ID, emailInvite);
    const db = authedAs(RECIPIENT, RECIPIENT_EMAIL);
    await assertFails(
      updateDoc(doc(db, 'contactRequests', REQ_ID), {
        status: 'accepted',
        acceptedAt: serverTimestamp(),
        acceptedByUserId: ATTACKER,
      })
    );
  });
});

describe('contactRequests: registered-recipient and sender paths still work', () => {
  it('ALLOWS the registered recipient (toUserId) to accept via status/respondedAt', async () => {
    const REQ_ID = 'req_registered';
    await seedRequest(REQ_ID, {
      fromUserId: INVITER,
      toUserId: RECIPIENT,
      toEmail: RECIPIENT_EMAIL,
      status: 'pending',
    });
    const db = authedAs(RECIPIENT, RECIPIENT_EMAIL);
    await assertSucceeds(
      updateDoc(doc(db, 'contactRequests', REQ_ID), {
        status: 'accepted',
        respondedAt: serverTimestamp(),
      })
    );
  });

  it('DENIES a non-recipient registered user from accepting (toUserId mismatch)', async () => {
    const REQ_ID = 'req_registered2';
    await seedRequest(REQ_ID, {
      fromUserId: INVITER,
      toUserId: RECIPIENT,
      toEmail: RECIPIENT_EMAIL,
      status: 'pending',
    });
    const db = authedAs(ATTACKER, ATTACKER_EMAIL);
    await assertFails(
      updateDoc(doc(db, 'contactRequests', REQ_ID), {
        status: 'accepted',
        respondedAt: serverTimestamp(),
      })
    );
  });

  it('ALLOWS the sender to update their own request', async () => {
    const REQ_ID = 'req_sender';
    await seedRequest(REQ_ID, {
      fromUserId: INVITER,
      toUserId: RECIPIENT,
      toEmail: RECIPIENT_EMAIL,
      status: 'pending',
    });
    const db = authedAs(INVITER, 'inviter@example.com');
    await assertSucceeds(
      updateDoc(doc(db, 'contactRequests', REQ_ID), { status: 'cancelled' })
    );
  });

  it('creating a request is allowed only when fromUserId is the caller', async () => {
    const dbGood = authedAs(INVITER, 'inviter@example.com');
    await assertSucceeds(
      setDoc(doc(dbGood, 'contactRequests', 'req_create_ok'), {
        fromUserId: INVITER,
        toEmail: RECIPIENT_EMAIL,
        status: 'pending',
      })
    );
    const dbBad = authedAs(ATTACKER, ATTACKER_EMAIL);
    await assertFails(
      setDoc(doc(dbBad, 'contactRequests', 'req_create_bad'), {
        fromUserId: INVITER, // spoofing another sender
        toEmail: RECIPIENT_EMAIL,
        status: 'pending',
      })
    );
  });
});
