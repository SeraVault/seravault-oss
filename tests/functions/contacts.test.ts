/**
 * Contact requests and invitations: who gets mail, and whose address is shown.
 *
 * Every profile here carries a false `email`, because users can write their own
 * profile. Only the address Supabase Auth holds may be mailed or displayed.
 */
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { PASSWORD, adminAuth, callAs, db, eventually, mailbox, personId } from '../support';

const run = randomUUID().slice(0, 6);
const uid = (name: string) => personId(`${name}-${run}`);
const mail = (name: string) => `${name}-${run}@real.test`;
const spoofed = (name: string) => `${name}-${run}@spoofed.test`;

async function person(name: string, profileEmail = spoofed(name)) {
  await adminAuth.createUser({ uid: uid(name), email: mail(name), password: PASSWORD });
  await db.doc(`users/${uid(name)}`).set({ displayName: name, email: profileEmail, publicKey: 'pk' });
}

const request = (id: string, from: string, to: object) =>
  db.doc(`contactRequests/${id}-${run}`).set({
    fromUserId: uid(from), fromUserEmail: 'ceo@spoofed.test', fromUserDisplayName: 'The CEO',
    isInvitation: true, status: 'pending', ...to,
  });
const getRequest = async (id: string) => (await db.doc(`contactRequests/${id}-${run}`).get()).data()!;
const mailTo = mailbox;
const settle = () => new Promise(r => setTimeout(r, 3000));
const contactOf = async (a: string, b: string) =>
  (await db.doc(`contacts/${[uid(a), uid(b)].sort().join('_')}`).get()).data();

const victim = (n: number) => `victim${n}-${run}@x.test`;
const BAD_ADDRESSES = [
  `${victim(1)}, ${victim(2)}`, `${victim(1)};${victim(2)}`, `${victim(1)} ${victim(2)}`,
  `${victim(1)}\n${victim(2)}`, `Someone <${victim(1)}>`, `group:${victim(1)};`,
  [victim(1), victim(2)], { address: victim(1) },
];

beforeAll(async () => {
  await Promise.all([
    person('alice'), person('bob', `${victim(3)}, ${victim(4)}`), person('carol'), person('dave'),
    person('mallory'), person('spammer'), person('inviter'),
  ]);
  await adminAuth.createUser({ uid: uid('phone') });
  await db.doc(`users/${uid('phone')}`).set({ displayName: 'phone', email: victim(5) });
  await db.doc(`contacts/${[uid('alice'), uid('carol')].sort().join('_')}`).set({
    userId1: uid('alice'), userId2: uid('carol'), status: 'blocked', blockedByUserId: uid('carol'),
  });

  await Promise.all([
    request('bob', 'alice', { toUserId: uid('bob'), toEmail: victim(6) }),
    request('carol', 'alice', { toUserId: uid('carol'), toEmail: mail('carol') }),
    request('phone', 'alice', { toUserId: uid('phone'), toEmail: victim(7) }),
    request('ghost', 'alice', { toUserId: uid('ghost'), toEmail: victim(8) }),
    request('new', 'alice', { toEmail: mail('newcomer') }),
    ...BAD_ADDRESSES.map((toEmail, i) => request(`bad${i}`, 'mallory', { toEmail })),
  ]);
  const ids = ['bob', 'carol', 'phone', 'ghost', 'new', ...BAD_ADDRESSES.map((_, i) => `bad${i}`)];
  await Promise.all(ids.map(id => eventually(async () => (await getRequest(id)).expiresAt, `request ${id}`, 40_000)));
  await eventually(async () => (await mailTo(mail('bob'))).length, 'mail to bob');
  await eventually(async () => (await mailTo(mail('newcomer'))).length, 'mail to the newcomer');
  await settle(); // time for mail that must not be sent to turn up
});

describe('contact request mail', () => {
  it('goes once to the sign-in address, never to one a user typed', async () => {
    expect(await mailTo(mail('bob'))).toHaveLength(1);
    expect(await mailTo(mail('newcomer'))).toHaveLength(1);
    expect(JSON.stringify((await mailbox()).map((m: any) => m.to))).not.toContain(`-${run}@x.test`);
  });

  it('names the real sender', async () => {
    for (const to of ['bob', 'newcomer']) {
      const [{ subject, html }] = await mailTo(mail(to));
      expect(subject).toContain('alice');
      expect(html).toContain(mail('alice'));
      expect(subject + html).not.toMatch(/spoofed\.test|The CEO/);
    }
    expect((await getRequest('bob')).fromUserEmail).toBe(mail('alice'));
    expect((await getRequest('new')).fromUserEmail).toBe(mail('alice'));
  });

  it('does not reach someone who blocked the sender', async () => {
    expect(await mailTo(mail('carol'))).toHaveLength(0);
    const seen = await db.collectionGroup('notifications').get();
    const recipients = seen.docs.map((d: any) => d.data().recipientId);
    expect(recipients).not.toContain(uid('carol'));
    expect(recipients).toEqual(expect.arrayContaining([uid('bob'), uid('phone')]));
  });

  it.each([
    ['requests to members', 'spammer', { toUserId: uid('dave'), toEmail: mail('dave') }, mail('dave')],
    ['invitations', 'inviter', { toEmail: mail('stranger') }, mail('stranger')],
  ])('stops after 20 %s a day', async (_, from, to, address) => {
    await Promise.all(Array.from({ length: 24 }, (_, i) => request(`${from}${i}`, from, to)));
    await eventually(async () => (await mailTo(address)).length >= 20, '20 messages', 35_000);
    await settle();
    expect(await mailTo(address)).toHaveLength(20);
  });
});

describe('contact details', () => {
  it('lookups return the sign-in address', async () => {
    const profile = await callAs(uid('bob'), 'lookupUserPublicProfile', { uid: uid('alice') });
    const byEmail = await callAs(uid('bob'), 'lookupUserByEmail', { email: mail('alice') });
    for (const found of [profile, byEmail]) {
      expect(found.error).toBeUndefined();
      expect(JSON.stringify(found.result)).toContain(mail('alice'));
      expect(JSON.stringify(found.result)).not.toContain('spoofed.test');
    }
  });

  it('only the person an invitation is addressed to can accept it', async () => {
    await request('accept', 'alice', { toEmail: mail('dave') });
    await eventually(async () => (await getRequest('accept')).expiresAt, 'the invitation');

    const stolen = await callAs(uid('mallory'), 'acceptInvitation', { invitationId: `accept-${run}` });
    expect(stolen.error.status).toBe('PERMISSION_DENIED');
    expect(await contactOf('alice', 'mallory')).toBeUndefined();

    const accepted = await callAs(uid('dave'), 'acceptInvitation', { invitationId: `accept-${run}` });
    expect(accepted.error).toBeUndefined();
    const contact = await contactOf('alice', 'dave');
    expect(contact.status).toBe('accepted');
    expect([contact.user1Email, contact.user2Email].sort()).toEqual([mail('alice'), mail('dave')]);
  });

});
