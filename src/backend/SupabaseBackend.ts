/**
 * Supabase implementation of the Backend interface.
 *
 * Documents: src/backend/supabase/vaultStore.ts (offline-first) on top of the
 * vault_* functions in supabase/migrations/20261229000000_vault_documents.sql,
 * which hold the access rules, notifications and account functions.
 *
 * Errors carry codes like 'auth/invalid-credential', because the screens look for those.
 */
import { createClient, type AuthError, type Session, type User as SupabaseUser } from '@supabase/supabase-js';
import type {
  BackendInterface, User, UserProfile, FileRecord, FolderRecord, ContactRecord, ContactRequest, QueryConstraint,
} from './BackendInterface';
import { openLocalDb } from './supabase/localDb';
import { FieldChange, decode, encode, type Doc, type Op } from './supabase/values';
import { makeRpc, makeServer } from './supabase/server';
import { Refused, VaultStore } from './supabase/vaultStore';

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL as string;
const SESSION_KEY = 'seravault-supabase-session';
const BUCKET = 'files';

const supabase = createClient(SUPABASE_URL, import.meta.env.VITE_SUPABASE_ANON_KEY as string, {
  auth: { storageKey: SESSION_KEY, flowType: 'pkce', detectSessionInUrl: true, persistSession: true, autoRefreshToken: true },
});

const coded = (code: string, message = code) => Object.assign(new Error(message), { code });
const offline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

// ── Errors ──────────────────────────────────────────────────────────────────

const AUTH_CODES: Record<string, string> = {
  invalid_credentials: 'auth/invalid-credential',
  email_exists: 'auth/email-already-in-use',
  user_already_exists: 'auth/email-already-in-use',
  email_address_invalid: 'auth/invalid-email',
  weak_password: 'auth/weak-password',
  phone_exists: 'auth/credential-already-in-use',
  identity_already_exists: 'auth/credential-already-in-use',
  otp_expired: 'auth/invalid-verification-code', // Supabase says this for a wrong code too
  over_request_rate_limit: 'auth/too-many-requests',
  over_sms_send_rate_limit: 'auth/too-many-requests',
  over_email_send_rate_limit: 'auth/too-many-requests',
  signup_disabled: 'auth/operation-not-allowed',
  email_provider_disabled: 'auth/operation-not-allowed',
  phone_provider_disabled: 'auth/operation-not-allowed',
  provider_disabled: 'auth/operation-not-allowed',
  reauthentication_needed: 'auth/requires-recent-login',
  user_banned: 'auth/user-disabled',
};
const PHONE_FORMAT = /phone number/i;
const EMAIL_FORMAT = /(validate|invalid).*email/i;

function authError(error: AuthError): Error {
  const code = AUTH_CODES[error.code ?? '']
    ?? (error.name === 'AuthRetryableFetchError' ? 'auth/network-request-failed'
      : PHONE_FORMAT.test(error.message) ? 'auth/invalid-phone-number'
        : EMAIL_FORMAT.test(error.message) ? 'auth/invalid-email'
          : `auth/${(error.code ?? 'internal-error').replace(/_/g, '-')}`);
  return coded(code, error.message);
}

const rpc = makeRpc(supabase);

/** For functions that report a problem instead of failing. */
async function rpcOrThrow(name: string, args: Record<string, unknown>): Promise<void> {
  const { error } = await rpc<{ error?: string }>(name, args);
  if (error === 'app/last-method') throw coded(error, 'Cannot remove the only authentication method. Add another method first.');
  if (error) throw coded(error);
}

// ── People ──────────────────────────────────────────────────────────────────

const OAUTH: Record<string, string> = {
  'google.com': 'google', 'github.com': 'github', 'facebook.com': 'facebook',
  'twitter.com': 'twitter', 'apple.com': 'apple', 'microsoft.com': 'azure',
};
const oauthName = (providerId: string) => OAUTH[providerId] ?? providerId;
const oauthId = (provider: string) => Object.entries(OAUTH).find(([, p]) => p === provider)?.[0] ?? provider;

function toUser(u: SupabaseUser, hasPassword: boolean): User {
  const meta = u.user_metadata ?? {};
  const email = u.email || null;
  const phoneNumber = u.phone ? `+${u.phone.replace(/^\+/, '')}` : null;
  const displayName = meta.full_name ?? meta.name ?? null;
  const oauth = (u.identities ?? []).filter(i => !['email', 'phone'].includes(i.provider));
  return {
    uid: u.id,
    email,
    displayName,
    phoneNumber,
    photoURL: meta.avatar_url ?? null,
    // Verified by our own link (vault_verify_email), or vouched for by the OAuth
    // provider. Supabase's email_confirmed_at says nothing here: it is always set.
    emailVerified: !!email && (u.app_metadata?.verified_email === email
      || oauth.some(i => i.identity_data?.email === email && i.identity_data?.email_verified === true)),
    providerData: [
      ...(hasPassword && email ? [{ providerId: 'password', uid: email, email, displayName, phoneNumber: null, photoURL: null }] : []),
      ...(phoneNumber ? [{ providerId: 'phone', uid: phoneNumber, email: null, displayName: null, phoneNumber, photoURL: null }] : []),
      ...oauth.map(i => ({
        providerId: oauthId(i.provider), uid: i.id, phoneNumber: null,
        email: i.identity_data?.email ?? null,
        displayName: i.identity_data?.full_name ?? i.identity_data?.name ?? null,
        photoURL: i.identity_data?.avatar_url ?? null,
      })),
    ],
  };
}

function storedSession(): Session | null {
  try {
    const s = JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null');
    return s?.user?.id ? s : null;
  } catch {
    return null;
  }
}

/** "files/<uid>/<id>" is object "<uid>/<id>" in the bucket. */
const objectName = (path: string) => path.replace(/^\/?files\//, '');

const withId = ([id, data]: [string, Doc]) => ({ id, ...decode(data) });

const debounce = (run: () => void, ms: number) => {
  let timer: ReturnType<typeof setTimeout>;
  return { call: () => { clearTimeout(timer); timer = setTimeout(run, ms); }, cancel: () => clearTimeout(timer) };
};

export class SupabaseBackend implements BackendInterface {
  private user: User | null = null;
  private raw: SupabaseUser | null = null;
  private hasPassword = false;
  private store: Promise<VaultStore> | null = null;
  private stopWatching: (() => void) | null = null;
  private readonly authListeners = new Set<(user: User | null) => void>();
  private readonly ready: Promise<void>;
  private isReady = false;

  constructor() {
    this.ready = this.restoreSession().finally(() => { this.isReady = true; });
  }

  // ==========================================================================
  // SESSION
  // ==========================================================================

  private async restoreSession(): Promise<void> {
    let initialised!: () => void;
    const initial = new Promise<void>(done => { initialised = done; });

    // Supabase holds a lock while it runs this callback, so nothing in it may
    // wait for another Supabase call.
    supabase.auth.onAuthStateChange((event, session) => {
      setTimeout(() => {
        // Offline with an expired token, Supabase reports no session, though the
        // stored one is still good. Only an actual sign-out ends it.
        const user = session?.user ?? (event === 'SIGNED_OUT' ? null : storedSession()?.user ?? null);
        void this.setUser(user).then(initialised);
      }, 0);
    });

    // It may try for a long time to refresh a token over a dead connection.
    await Promise.race([initial, new Promise(done => setTimeout(done, offline() ? 0 : 4000))]);
    if (!this.raw) await this.setUser(storedSession()?.user ?? null);
  }

  private async setUser(raw: SupabaseUser | null, force = false): Promise<void> {
    const before = JSON.stringify(this.user);
    const switched = raw?.id !== this.raw?.id;
    this.raw = raw;
    if (switched) {
      this.unbind();
      this.hasPassword = !!raw?.identities?.some(i => i.provider === 'email');
      if (raw) this.bind(raw.id);
    }
    this.user = raw && toUser(raw, this.hasPassword);
    if (switched || force) void this.refreshMethods();
    // A renewed token is not news to the app.
    if (this.isReady && (raw?.id ?? null) !== (before === 'null' ? null : JSON.parse(before).uid)) {
      this.authListeners.forEach(l => l(this.user));
    }
  }

  private async refreshMethods(): Promise<void> {
    const uid = this.raw?.id;
    if (!uid || offline()) return;
    const has = await rpc<boolean>('vault_has_password').catch(() => this.hasPassword);
    if (this.raw?.id !== uid) return;
    this.hasPassword = !!has;
    this.user = toUser(this.raw, this.hasPassword);
  }

  /** Read the account again after changing it. */
  private async reload(): Promise<User> {
    const { data, error } = await supabase.auth.getUser();
    if (error) throw authError(error);
    await this.setUser(data.user);
    await this.refreshMethods();
    return this.user!;
  }

  private async signedIn(user: SupabaseUser | null | undefined): Promise<User> {
    if (!user) throw coded('auth/internal-error');
    await this.setUser(user);
    return this.user!;
  }

  private bind(uid: string): void {
    this.store = openLocalDb(uid).then(db => new VaultStore(uid, db, makeServer(rpc)));
    const sync = () => void this.store?.then(s => s.sync()).catch(() => {});
    const onVisible = () => { if (document.visibilityState === 'visible') sync(); };

    // The server announces that something changed for this person, not what.
    const channel = supabase.channel(`vault-${uid}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'vault_cursors', filter: `user_id=eq.${uid}` }, sync)
      .subscribe(status => { if (status === 'SUBSCRIBED') sync(); });
    // In case an announcement is missed.
    const timer = setInterval(onVisible, 60_000);
    window.addEventListener('online', sync);
    document.addEventListener('visibilitychange', onVisible);
    this.stopWatching = () => {
      clearInterval(timer);
      window.removeEventListener('online', sync);
      document.removeEventListener('visibilitychange', onVisible);
      void supabase.removeChannel(channel);
    };
    sync();
  }

  private unbind(forget = false): Promise<void> {
    this.stopWatching?.();
    this.stopWatching = null;
    const store = this.store;
    this.store = null;
    return store ? store.then(s => s.close(forget)).catch(() => {}) : Promise.resolve();
  }

  private async docs(): Promise<VaultStore> {
    await this.ready;
    if (!this.store) throw coded('permission-denied', 'Not signed in.');
    return this.store;
  }

  private needUser(): User {
    if (!this.user) throw new Error('No authenticated user found');
    return this.user;
  }

  // ==========================================================================
  // AUTHENTICATION
  // ==========================================================================

  getAuthInstance(): any { return supabase.auth; }
  getCurrentUser(): User | null { return this.user; }

  onAuthStateChanged(callback: (user: User | null) => void): () => void {
    let active = true;
    void this.ready.then(() => {
      if (!active) return;
      this.authListeners.add(callback);
      callback(this.user);
    });
    return () => { active = false; this.authListeners.delete(callback); };
  }

  async signInWithEmailAndPassword(email: string, password: string): Promise<User> {
    await this.ready;
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw authError(error);
    return this.signedIn(data.user);
  }

  async createUserWithEmailAndPassword(email: string, password: string): Promise<User> {
    await this.ready;
    const { data, error } = await supabase.auth.signUp({ email, password });
    if (error) throw authError(error);
    // The app sends its own verification mail and must be signed in to go on.
    if (!data.session) throw coded('auth/operation-not-allowed', 'Turn off "Confirm email" in the Supabase Auth settings: SeraVault verifies addresses itself.');
    return this.signedIn(data.user);
  }

  signInWithGoogle(): Promise<User> { return this.signInWithOAuth('google.com'); }
  linkWithGoogle(): Promise<User> { return this.linkWithOAuth('google.com'); }

  // OAuth leaves the page and comes back to it, so these never resolve.
  async signInWithOAuth(providerId: string): Promise<User> {
    await this.ready;
    const { error } = await supabase.auth.signInWithOAuth({
      provider: oauthName(providerId) as any, options: { redirectTo: window.location.href.split('#')[0] },
    });
    if (error) throw authError(error);
    return new Promise(() => {});
  }

  async linkWithOAuth(providerId: string): Promise<User> {
    this.needUser();
    const { error } = await supabase.auth.linkIdentity({
      provider: oauthName(providerId) as any, options: { redirectTo: window.location.href.split('#')[0] },
    });
    if (error) throw authError(error);
    return new Promise(() => {});
  }

  /** Supabase limits texts on the server; there is nothing to show. */
  createPhoneVerifier(): any { return { clear() {}, render: async () => 0, verify: async () => '' }; }

  async signInWithPhoneNumber(phone: string): Promise<any> {
    await this.ready;
    const { error } = await supabase.auth.signInWithOtp({ phone });
    if (error) throw authError(error);
    return this.phoneConfirmation(phone, 'sms');
  }

  linkWithPhoneNumber(phone: string): Promise<any> { return this.updatePhoneNumber(phone); }

  async updatePhoneNumber(phone: string): Promise<any> {
    this.needUser();
    const { error } = await supabase.auth.updateUser({ phone });
    if (error) throw authError(error);
    return this.phoneConfirmation(phone, 'phone_change');
  }

  private phoneConfirmation(phone: string, type: 'sms' | 'phone_change') {
    return {
      verificationId: phone,
      confirm: async (token: string) => {
        const { data, error } = await supabase.auth.verifyOtp({ phone, token, type });
        if (error) throw authError(error);
        return { user: await this.signedIn(data.user) };
      },
    };
  }

  async verifyPhoneCode(confirmation: any, code: string): Promise<User> { return (await confirmation.confirm(code)).user; }

  async sendPasswordResetEmail(email: string): Promise<void> {
    const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: `${window.location.origin}/reset-password` });
    if (error) throw authError(error);
  }

  /**
   * The mailed link carries a one-time token (supabase/templates/recovery.html),
   * used only now: mail scanners open links, and people open mail on other devices.
   */
  async completePasswordReset(token: string, newPassword: string): Promise<void> {
    await this.ready;
    const { data, error } = await supabase.auth.verifyOtp({ token_hash: token, type: 'recovery' });
    if (error) throw authError(error);
    const { error: failed } = await supabase.auth.updateUser({ password: newPassword });
    if (failed && failed.code !== 'same_password') throw authError(failed);
    await this.signedIn(data.user);
  }

  async sendEmailVerification(language?: string): Promise<void> {
    const user = this.needUser();
    const lang = language ?? (await this.getUserProfile(user.uid).catch(() => null))?.language ?? 'en';
    await rpc('vault_send_verification', { p_language: lang });
  }

  private async checkPassword(password: string): Promise<void> {
    const { email } = this.needUser();
    if (!email) throw new Error('No authenticated user found');
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw authError(error);
  }

  async updatePassword(currentPassword: string, newPassword: string): Promise<void> {
    await this.checkPassword(currentPassword);
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (error) throw authError(error);
  }

  /** Takes effect when the link sent to the new address is opened. */
  async updateEmail(currentPassword: string, newEmail: string): Promise<void> {
    const user = this.needUser();
    const language = (await this.getUserProfile(user.uid).catch(() => null))?.language ?? 'en';
    await rpcOrThrow('vault_change_email', { p_password: currentPassword, p_email: newEmail, p_language: language });
  }

  async linkEmailPassword(email: string, password: string): Promise<void> {
    const user = this.needUser();
    if (this.hasPassword) throw coded('auth/provider-already-linked');
    if (user.email && user.email.toLowerCase() !== email.trim().toLowerCase()) {
      throw coded('auth/email-mismatch', `Use ${user.email}, the email of this account.`);
    }
    const { error } = await supabase.auth.updateUser(user.email ? { password } : { email, password });
    if (error) throw authError(error);
    await this.reload();

    const profile = await this.getUserProfile(user.uid);
    // ensureUserProfile writes this placeholder for accounts without an email.
    if (profile && (!profile.email || profile.email === 'unknown@example.com')) {
      await this.updateDocument('users', user.uid, { email: email.trim().toLowerCase() });
    }
  }

  async unlinkProvider(providerId: string): Promise<void> {
    this.needUser();
    await rpcOrThrow('vault_unlink', { p_method: oauthName(providerId) });
    await this.reload();
  }

  getLinkedProviders(): string[] { return this.user?.providerData?.map(p => p.providerId) ?? []; }

  // The server reads the account itself, so a token never holds stale facts;
  // this only makes sure there is a valid one.
  async refreshAuthToken(): Promise<void> { await supabase.auth.getSession(); await this.refreshMethods(); }
  async getIdToken(): Promise<string | null> { return (await supabase.auth.getSession()).data.session?.access_token ?? null; }
  async reloadUser(): Promise<void> { this.needUser(); await this.reload(); }

  async signOut(): Promise<void> {
    const store = await this.store?.catch(() => null);
    if (store) {
      // Leave nothing behind, unless that would lose changes not yet delivered:
      // those stay (encrypted) and go out when this person signs in here again.
      await Promise.race([store.flush().catch(() => {}), new Promise(done => setTimeout(done, 2500))]);
      const empty = await store.pending().then(n => n === 0, () => false);
      await this.unbind(empty);
    }
    const { error } = await supabase.auth.signOut({ scope: 'local' });
    if (error) localStorage.removeItem(SESSION_KEY); // sign out here whatever the server says
    await this.setUser(null);
  }

  async deleteCurrentAccount(): Promise<void> {
    const { uid } = this.needUser();
    await this.docs().then(s => s.flush());
    // Deleting rows would leave the stored files themselves behind.
    for (;;) {
      const { data, error } = await supabase.storage.from(BUCKET).list(uid, { limit: 500 });
      if (error) throw error;
      if (!data.length) break;
      const { data: removed, error: failed } = await supabase.storage.from(BUCKET).remove(data.map(f => `${uid}/${f.name}`));
      if (failed) throw failed;
      if (!removed.length) throw new Error('Some stored files could not be deleted.');
    }
    await rpc('vault_delete_account');
    await this.unbind(true);
  }

  // ==========================================================================
  // DOCUMENTS
  // ==========================================================================

  private async write(ops: Op[]): Promise<void> { return (await this.docs()).write(ops); }

  async getDocument(coll: string, id: string): Promise<any | null> {
    const data = await (await this.docs()).get(coll, id);
    return data && withId([id, data]);
  }

  setDocument(coll: string, id: string, data: any, options?: { merge?: boolean }): Promise<void> {
    return this.write([{ op: options?.merge ? 'merge' : 'set', coll, id, data: encode(data) }]);
  }

  updateDocument(coll: string, id: string, data: Partial<any>): Promise<void> {
    return this.write([{ op: 'update', coll, id, data: encode(data) }]);
  }

  deleteDocument(coll: string, id: string): Promise<void> { return this.write([{ op: 'delete', coll, id }]); }

  async addDocument(coll: string, data: any): Promise<string> {
    const id = this.generateDocId();
    await this.setDocument(coll, id, data);
    return id;
  }
  addDocumentPath(path: string, data: any): Promise<string> { return this.addDocument(path, data); }

  generateDocId(): string { return crypto.randomUUID().replace(/-/g, ''); }

  async query(coll: string, constraints: QueryConstraint[], fromServer = false): Promise<any[]> {
    return (await (await this.docs()).query(coll, constraints, fromServer)).map(withId);
  }
  queryPath(path: string, constraints: QueryConstraint[]): Promise<any[]> { return this.query(path, constraints); }

  private watch(open: (store: VaultStore) => () => void): () => void {
    let stop: (() => void) | null = null;
    let cancelled = false;
    void this.docs().then(store => { if (!cancelled) stop = open(store); }, error => console.warn('Could not subscribe:', error));
    return () => { cancelled = true; stop?.(); };
  }

  subscribeToQuery(coll: string, constraints: QueryConstraint[], callback: (data: any[]) => void): () => void {
    return this.watch(store => store.watch(coll, constraints, rows => callback(rows.map(withId))));
  }
  subscribeToQueryPath(path: string, constraints: QueryConstraint[], callback: (data: any[]) => void): () => void {
    return this.subscribeToQuery(path, constraints, callback);
  }

  subscribeToDocument(coll: string, id: string, callback: (data: any | null) => void): () => void {
    return this.watch(store => store.watchDoc(coll, id, data => callback(data && withId([id, data]))));
  }
  subscribeToDocumentPath(path: string, callback: (data: any | null) => void): () => void {
    const parts = path.split('/');
    if (parts.length % 2) throw new Error(`Invalid document path: ${path}`);
    return this.subscribeToDocument(parts.slice(0, -1).join('/'), parts.at(-1)!, callback);
  }

  // Up to 500 at a time, each group all or nothing.
  private async batch(ops: Op[]): Promise<void> {
    for (let i = 0; i < ops.length; i += 500) await this.write(ops.slice(i, i + 500));
  }
  batchUpdate(ops: Array<{ collection: string; id: string; data: Partial<any> }>): Promise<void> {
    return this.batch(ops.map(o => ({ op: 'update', coll: o.collection, id: o.id, data: encode(o.data) })));
  }
  batchSet(ops: Array<{ collection: string; id: string; data: any }>): Promise<void> {
    return this.batch(ops.map(o => ({ op: 'set', coll: o.collection, id: o.id, data: encode(o.data) })));
  }
  batchDelete(ops: Array<{ collection: string; id: string }>): Promise<void> {
    return this.batch(ops.map(o => ({ op: 'delete', coll: o.collection, id: o.id })));
  }

  getServerTimestamp(): any { return new FieldChange({ $now: true }); }
  arrayUnion(...elements: any[]): any { return new FieldChange({ $union: elements }); }
  arrayRemove(...elements: any[]): any { return new FieldChange({ $remove: elements }); }
  increment(n: number): any { return new FieldChange({ $inc: n }); }
  deleteField(): any { return new FieldChange({ $delete: true }); }

  // ==========================================================================
  // PROFILES, FILES, FOLDERS, CONTACTS
  // ==========================================================================

  async getUserProfile(uid: string): Promise<UserProfile | null> {
    const data = await this.getDocument('users', uid);
    return data && { uid, ...data };
  }
  updateUserProfile(uid: string, data: Partial<UserProfile>): Promise<void> {
    return this.updateDocument('users', uid, { ...data, lastModified: this.getServerTimestamp() });
  }
  createUserProfile(profile: UserProfile): Promise<void> {
    return this.setDocument('users', profile.uid, { ...profile, ...this.created() });
  }
  private created() { return { createdAt: this.getServerTimestamp(), lastModified: this.getServerTimestamp() }; }

  createFile(file: Omit<FileRecord, 'id' | 'createdAt' | 'lastModified'>): Promise<string> {
    return this.addDocument('files', { ...file, ...this.created() });
  }
  getFile(id: string): Promise<FileRecord | null> { return this.getDocument('files', id); }
  updateFile(id: string, data: Partial<FileRecord>): Promise<void> {
    return this.updateDocument('files', id, { ...data, lastModified: this.getServerTimestamp() });
  }
  deleteFile(id: string): Promise<void> { return this.deleteDocument('files', id); }

  getUserFiles(uid: string): Promise<FileRecord[]> { return this.query('files', [{ type: 'where', field: 'owner', operator: '==', value: uid }]); }
  getSharedFiles(uid: string): Promise<FileRecord[]> {
    return this.query('files', [{ type: 'where', field: 'sharedWith', operator: 'array-contains', value: uid }]);
  }
  getFilesInFolder(uid: string, folderId: string | null): Promise<FileRecord[]> {
    return this.query('files', [
      { type: 'where', field: 'sharedWith', operator: 'array-contains', value: uid },
      { type: 'where', field: 'parent', operator: '==', value: folderId },
    ]);
  }

  /** Everything in `coll` this person owns or is a member of. */
  private subscribeToMine<T>(coll: string, uid: string, keep: (d: any) => boolean, callback: (rows: T[]) => void): () => void {
    let rows: any[] = [];
    const emit = debounce(() => callback(rows), 50);
    const stop = this.subscribeToQuery(coll, [], all => {
      rows = all.filter(d => (d.owner === uid || d.sharedWith?.includes(uid)) && keep(d));
      emit.call();
    });
    return () => { emit.cancel(); stop(); };
  }

  subscribeToUserFiles(uid: string, folderId: string | null, callback: (files: FileRecord[]) => void): () => void {
    // A file's folder is this person's own choice if they made one, else its parent.
    return this.subscribeToMine('files', uid, f => f.fileType !== 'attachment'
      && (f.userFolders?.[uid] !== undefined ? f.userFolders[uid] : f.parent) === folderId, callback);
  }
  subscribeToAllUserFiles(uid: string, callback: (files: FileRecord[]) => void): () => void {
    return this.subscribeToMine('files', uid, f => f.fileType !== 'attachment', callback);
  }

  createFolder(folder: Omit<FolderRecord, 'id' | 'createdAt' | 'lastModified'>): Promise<string> {
    return this.addDocument('folders', { ...folder, ...this.created() });
  }
  getFolder(id: string): Promise<FolderRecord | null> { return this.getDocument('folders', id); }
  updateFolder(id: string, data: Partial<FolderRecord>): Promise<void> {
    return this.updateDocument('folders', id, { ...data, lastModified: this.getServerTimestamp() });
  }
  deleteFolder(id: string): Promise<void> { return this.deleteDocument('folders', id); }
  getUserFolders(uid: string): Promise<FolderRecord[]> { return this.query('folders', [{ type: 'where', field: 'owner', operator: '==', value: uid }]); }
  subscribeToUserFolders(uid: string, callback: (folders: FolderRecord[]) => void): () => void {
    return this.subscribeToMine('folders', uid, () => true, callback);
  }

  getContact(id: string): Promise<ContactRecord | null> { return this.getDocument('contacts', id); }
  createContact(contact: Omit<ContactRecord, 'id' | 'createdAt' | 'lastInteractionAt'>): Promise<string> {
    const id = [contact.userId1, contact.userId2].sort().join('_'); // the server accepts no other id
    return this.setDocument('contacts', id, {
      ...contact, createdAt: this.getServerTimestamp(), lastInteractionAt: this.getServerTimestamp(),
    }).then(() => id);
  }
  updateContact(id: string, data: Partial<ContactRecord>): Promise<void> {
    return this.updateDocument('contacts', id, { ...data, lastInteractionAt: this.getServerTimestamp() });
  }
  deleteContact(id: string): Promise<void> { return this.deleteDocument('contacts', id); }
  getUserContacts(uid: string): Promise<ContactRecord[]> {
    return this.query('contacts', []).then(all => all.filter(c => c.userId1 === uid || c.userId2 === uid));
  }

  createContactRequest(request: Omit<ContactRequest, 'id' | 'createdAt'>): Promise<string> {
    return this.addDocument('contactRequests', { ...request, createdAt: this.getServerTimestamp() });
  }
  getContactRequest(id: string): Promise<ContactRequest | null> { return this.getDocument('contactRequests', id); }
  updateContactRequest(id: string, data: Partial<ContactRequest>): Promise<void> { return this.updateDocument('contactRequests', id, data); }
  deleteContactRequest(id: string): Promise<void> { return this.deleteDocument('contactRequests', id); }
  getUserContactRequests(uid: string): Promise<ContactRequest[]> {
    return this.query('contactRequests', [{ type: 'where', field: 'toUserId', operator: '==', value: uid }]);
  }

  // ==========================================================================
  // STORED FILES
  // ==========================================================================

  private storageError(error: { message: string }): Error {
    const status = Number((error as any).status ?? (error as any).statusCode);
    // Supabase answers "not found" for files this person may not see.
    const code = status === 400 || status === 404 ? 'storage/object-not-found' : status === 403 ? 'storage/unauthorized' : 'storage/unknown';
    return coded(code, error.message);
  }

  async uploadFile(path: string, data: Uint8Array, metadata?: any): Promise<void> {
    await this.ready;
    const { error } = await supabase.storage.from(BUCKET).upload(objectName(path), new Blob([data as BlobPart]), {
      upsert: true, contentType: metadata?.contentType ?? 'application/octet-stream', cacheControl: '0',
    });
    if (error) throw this.storageError(error);
  }

  async downloadFile(path: string): Promise<Uint8Array> {
    await this.ready;
    const { data, error } = await supabase.storage.from(BUCKET).download(objectName(path), {}, { cache: 'no-store' });
    if (error) throw this.storageError(error);
    return new Uint8Array(await data.arrayBuffer());
  }

  async getFileDownloadURL(path: string): Promise<string> {
    const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(objectName(path), 3600);
    if (error) throw this.storageError(error);
    return data.signedUrl;
  }

  async deleteStorageFile(path: string): Promise<void> {
    const { data, error } = await supabase.storage.from(BUCKET).remove([objectName(path)]);
    if (error) throw this.storageError(error);
    if (!data.length) throw coded('storage/object-not-found');
  }

  async listStorageFiles(path: string): Promise<{ items: string[]; prefixes: string[] }> {
    const folder = path.replace(/\/$/, '');
    const items: string[] = [];
    const prefixes: string[] = [];
    for (let offset = 0; ; offset += 500) {
      const { data, error } = await supabase.storage.from(BUCKET).list(objectName(`${folder}/`).replace(/\/$/, ''), { limit: 500, offset });
      if (error) throw this.storageError(error);
      for (const f of data) (f.id ? items : prefixes).push(`${folder}/${f.name}`);
      if (data.length < 500) return { items, prefixes };
    }
  }

  // ==========================================================================
  // SERVER FUNCTIONS
  // ==========================================================================

  async callFunction<TRequest = any, TResponse = any>(name: string, data?: TRequest): Promise<TResponse> {
    const d = (data ?? {}) as any;
    const run = async (): Promise<any> => {
      switch (name) {
        case 'lookupUserByEmail': return rpc('vault_lookup_user', { p_email: d.email });
        case 'lookupUserPublicProfile': return rpc('vault_lookup_user', { p_uid: d.uid });
        case 'acceptInvitation': return rpc('vault_accept_invitation', { p_id: d.invitationId });
        case 'markNotificationAsRead': return rpc('vault_mark_read', { p_id: d.notificationId });
        case 'markAllNotificationsAsRead': return rpc('vault_mark_read');
        case 'sendSupportEmail': return rpc('vault_support_email', { p_subject: d.subject, p_message: d.message, p_name: d.userName });
        case 'verifyEmailToken': {
          const result = await rpc('vault_verify_email', { p_token: d.token });
          if (this.user) await this.reload().catch(() => {});
          return result;
        }
        case 'deleteUserAccount': await this.deleteCurrentAccount(); return { success: true };
        default: throw new Refused('unimplemented', `${name} is not available with Supabase.`);
      }
    };
    return run();
  }

  // ==========================================================================
  // PUSH NOTIFICATIONS (standard Web Push, through public/sw.js)
  // ==========================================================================

  /** The browser's push subscription, as text that is safe in a document id. */
  async getMessagingToken(): Promise<string | null> {
    const key = import.meta.env.VITE_VAPID_PUBLIC_KEY as string | undefined;
    if (!key || !('serviceWorker' in navigator) || !('PushManager' in window)) return null;
    try {
      const { pushManager } = await navigator.serviceWorker.ready;
      const subscription = await pushManager.getSubscription()
        ?? await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      return btoa(JSON.stringify(subscription)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    } catch (error) {
      console.error('Could not subscribe to push notifications:', error);
      return null;
    }
  }

  onMessageReceived(callback: (payload: any) => void): () => void {
    if (!('serviceWorker' in navigator)) return () => {};
    const heard = (e: MessageEvent) => { if (e.data?.type === 'PUSH_RECEIVED') callback(e.data.payload); };
    navigator.serviceWorker.addEventListener('message', heard);
    return () => navigator.serviceWorker.removeEventListener('message', heard);
  }

  async requestNotificationPermission(): Promise<string> {
    return Notification.requestPermission().catch(() => 'denied');
  }

  async deleteMessagingToken(): Promise<void> {
    const registration = await navigator.serviceWorker?.getRegistration();
    await (await registration?.pushManager.getSubscription())?.unsubscribe();
  }

  /** For reading back what was just written, where that must be certain. */
  async flush(): Promise<void> { await (await this.docs()).flush(); }
  async fromServer(coll: string, id: string): Promise<any | null> {
    return decode(await (await this.docs()).getFromServer(coll, id));
  }
}

export const supabaseBackend = new SupabaseBackend();
export const backend = supabaseBackend;

// Used by src/services/keyManagement.ts.
export const waitForDatabaseSync = () => supabaseBackend.flush();

export const getUserProfileFromServer = async (uid: string): Promise<UserProfile | null> => {
  const profile = await supabaseBackend.fromServer('users', uid);
  // Key material lives in the owner-only subcollection and wins over the profile's.
  return profile && { uid, ...profile, ...await supabaseBackend.fromServer(`users/${uid}/private`, 'keys') };
};
