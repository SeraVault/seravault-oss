import { backendService } from './backend/BackendService';
import type { QueryConstraint, UserProfile } from './backend/BackendInterface';

// Re-export types if needed or define locally to match existing usage
export type { UserProfile };

export interface Folder {
  id?: string;
  owner: string;
  name: string | { ciphertext: string; nonce: string };
  parent: string | null;
  createdAt: any;
  encryptedKeys?: { [uid: string]: string };
  sharedWith?: string[]; // User IDs that have access to this folder
  // ACL (v1.1.0): per-user permission level; owner implicit. See services/permissions.ts.
  permissions?: { [uid: string]: 'read' | 'write' | 'full' };
  userFolders?: { [uid: string]: string | null }; // Per-user folder location for shared folders
  archivedBy?: string[]; // UIDs of users who have archived this folder
}

export interface Group {
  id?: string;
  owner: string;
  name: string | { ciphertext: string; nonce: string };
  description?: string | { ciphertext: string; nonce: string };
  members: string[] | { ciphertext: string; nonce: string };
  memberKeys?: { [uid: string]: string };
  createdAt: any;
  updatedAt: any;
  isEncrypted?: boolean;
}

// In-memory cache for user profiles — avoids redundant database reads across components
const USER_PROFILE_CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const userProfileCache = new Map<string, { profile: UserProfile | null; fetchedAt: number }>();

export function clearUserProfileCache(): void {
  userProfileCache.clear();
}

// Sensitive private-key material now lives in the owner-only subcollection
// users/{uid}/private/keys (see sv.check_write), not in the shared-readable
// parent /users/{uid} doc. These are the fields that move.
// NOTE: omitting a field here silently strips it.
const PRIVATE_KEY_FIELDS = [
  'encryptedPrivateKey', 'biometricKeys', 'biometricKey',
  'encryptedPrivateKeyV4', 'wrappedDeks',
] as const;
type PrivateKeyField = typeof PRIVATE_KEY_FIELDS[number];
const PRIVATE_KEYS_PATH = (uid: string) => `users/${uid}/private`;
const PRIVATE_KEYS_DOC = 'keys';

// Fields the client may never write: Database rules reject them on create,
// and on update reject any CHANGE to them. Several callers legitimately spread
// a previously-fetched profile back (useProfileManagement,
// ProfilePage), which would re-send these unchanged — tolerated by the update
// rule, but only as long as the client's cached copy exactly matches the
// server's. Stripping them centrally removes that dependency entirely: a stale
// cached emailVerified can never turn a profile save into a permission error.
// They are owned by server functions (verifyEmailToken, storage accounting).
const SERVER_OWNED_FIELDS = [
  'emailVerified', 'emailVerifiedAt',
  'storageUsed', 'firestoreUsed', 'storageUpdatedAt', 'firestoreUpdatedAt',
] as const;

function stripServerOwnedFields(data: Record<string, unknown>): Record<string, unknown> {
  const out = { ...data };
  for (const f of SERVER_OWNED_FIELDS) delete out[f];
  return out;
}

/** True only for the currently-authenticated user's own uid. The private
 *  subcollection is rule-denied for any other user, so we must not read it
 *  during cross-user profile gets (sharing/encryption), which only need
 *  publicKey/email/displayName from the parent doc. */
function isOwnUid(uid: string): boolean {
  return backendService.auth.getCurrentUser()?.uid === uid;
}

/** Read the owner-only private key material, or null if not yet migrated / absent. */
async function readPrivateKeyMaterial(uid: string): Promise<Partial<UserProfile> | null> {
  try {
    const doc = await backendService.documents.get(PRIVATE_KEYS_PATH(uid), PRIVATE_KEYS_DOC);
    return (doc as Partial<UserProfile>) ?? null;
  } catch {
    // Absent doc or (defensively) a denied read for a non-owner: fall back to legacy fields.
    return null;
  }
}

/**
 * Read the CURRENT user's own full profile, always overlaying private key
 * material (encryptedPrivateKey, biometricKeys, biometricKey) from the
 * owner-only subcollection.
 *
 * Unlike getUserProfile, this NEVER routes through the cross-user public-lookup
 * server function and does NOT depend on isOwnUid() / auth timing. Unlock paths
 * (biometric/hardware/passphrase) must always see the caller's own key material
 * even if backendService.auth.getCurrentUser() hasn't settled yet — otherwise
 * getUserProfile would return a public-only profile with no biometricKeys and
 * the device-unlock flow would report "no passkeys available". Callers must
 * only ever pass the current user's own uid (rules require it).
 */
export const getOwnProfileWithKeys = async (uid: string): Promise<UserProfile | null> => {
  const profile = await backendService.users.get(uid) as UserProfile | null;
  if (!profile) return null;
  const priv = await readPrivateKeyMaterial(uid);
  if (priv) {
    for (const f of PRIVATE_KEY_FIELDS) {
      if (priv[f] !== undefined) (profile as any)[f] = priv[f];
    }
  }
  return profile;
};

/** Write private key material to the owner-only subcollection (merge). */
/**
 * Map-valued private fields. Writing these with `merge: true` DEEP-merges, so a
 * key omitted from the payload is left in place rather than deleted — which
 * made credential removal a no-op server-side: the caller builds the surviving
 * map, but the removed entry silently survived the write.
 *
 * The doc also holds encryptedPrivateKey / encryptedPrivateKeyV4, so writing it
 * without merge is not an option: a partial write would destroy key material.
 * Instead we diff against the current document and tombstone the keys the
 * caller dropped.
 */
const PRIVATE_MAP_FIELDS = ['biometricKeys', 'wrappedDeks'] as const;

export async function writePrivateKeyMaterial(uid: string, fields: Partial<UserProfile>): Promise<void> {
  const payload: Record<string, unknown> = {};
  for (const f of PRIVATE_KEY_FIELDS) {
    if (fields[f] !== undefined) payload[f] = fields[f];
  }
  if (Object.keys(payload).length === 0) return;

  // Tombstone removed map entries so the merge write actually deletes them.
  //
  // DANGER: this makes every write of these fields AUTHORITATIVE — a caller that
  // passes a partial map now DELETES the entries it omitted, where merge
  // previously preserved them. Callers must therefore always send the complete
  // intended map (spread the existing one, or deliberately narrow it, as
  // rotateDekToPassphraseOnly does). Dropping a wrappedDeks entry by accident
  // takes an unlock method away from the user, so the diff is logged.
  const mapFieldsBeingWritten = PRIVATE_MAP_FIELDS.filter(
    (f) => payload[f] && typeof payload[f] === 'object'
  );
  if (mapFieldsBeingWritten.length > 0) {
    const current = await readPrivateKeyMaterial(uid);
    if (current) {
      // Resolved lazily: the sentinel is only meaningful when something is
      // actually being removed, and the common case drops nothing.
      let del: unknown;
      for (const f of mapFieldsBeingWritten) {
        const before = (current[f] || {}) as Record<string, unknown>;
        const after = payload[f] as Record<string, unknown>;
        for (const key of Object.keys(before)) {
          if (!(key in after)) {
            if (del === undefined) del = backendService.utils.deleteField();
            after[key] = del;
            // Losing a wrappedDeks entry silently removes an unlock method, so
            // make every deletion visible even when it is intended.
            console.warn(`[keys] ${f}: dropping "${key}" (not present in the written map)`);
          }
        }
      }
    }
  }

  await backendService.documents.set(PRIVATE_KEYS_PATH(uid), PRIVATE_KEYS_DOC, payload, { merge: true });
  userProfileCache.delete(uid);
}

export const getUserProfile = async (uid: string): Promise<UserProfile | null> => {
  const cached = userProfileCache.get(uid);
  if (cached && Date.now() - cached.fetchedAt < USER_PROFILE_CACHE_TTL) {
    return cached.profile;
  }

  // Cross-user reads: clients can no longer get another user's /users doc
  // (owner-only). Resolve the PUBLIC profile via the server
  // Function instead. Every cross-user caller of getUserProfile consumes only
  // public fields (publicKey / email / displayName), so this is transparent.
  if (!isOwnUid(uid)) {
    let publicProfile: UserProfile | null = null;
    try {
      const pub = await backendService.functions.call<{ uid: string }, PublicProfile | null>(
        'lookupUserPublicProfile',
        { uid }
      );
      publicProfile = pub
        ? ({ uid, email: pub.email, displayName: pub.displayName, publicKey: pub.publicKey ?? undefined } as UserProfile)
        : null;
    } catch (err) {
      console.warn(`getUserProfile: public lookup failed for ${uid}:`, err);
      publicProfile = null;
    }
    userProfileCache.set(uid, { profile: publicProfile, fetchedAt: Date.now() });
    return publicProfile;
  }

  // Own profile: direct read + overlay private key material from the
  // owner-only subcollection (source of truth). Subcollection wins; legacy
  // parent-doc fields remain as a fallback for users not yet backfilled.
  const profile = await backendService.users.get(uid) as UserProfile | null;
  if (profile) {
    const priv = await readPrivateKeyMaterial(uid);
    if (priv) {
      for (const f of PRIVATE_KEY_FIELDS) {
        if (priv[f] !== undefined) (profile as any)[f] = priv[f];
      }
    }
  }

  userProfileCache.set(uid, { profile, fetchedAt: Date.now() });
  return profile;
};

interface PublicProfile {
  uid: string;
  email: string;
  displayName: string;
  publicKey: string | null;
}

/**
 * Resolve another user's PUBLIC profile by uid via the lookupUserPublicProfile
 * server function. Clients can no longer read the /users collection for other
 * users (get is owner-only, list is denied) to prevent email/PII harvesting —
 * cross-user public lookups must go through the function, which returns only
 * public fields. For the CURRENT user's own uid we read the profile directly
 * (allowed by rules and cheaper).
 */
async function resolvePublicProfile(uid: string): Promise<PublicProfile | null> {
  const currentUid = backendService.auth.getCurrentUser()?.uid;
  if (currentUid === uid) {
    const own = await getUserProfile(uid);
    return own
      ? { uid, email: own.email, displayName: own.displayName, publicKey: own.publicKey ?? null }
      : null;
  }
  return backendService.functions.call<{ uid: string }, PublicProfile | null>(
    'lookupUserPublicProfile',
    { uid }
  );
}

export const getUserPublicProfile = async (uid: string): Promise<{ displayName: string; email: string; publicKey?: string } | null> => {
  const profile = await resolvePublicProfile(uid);
  if (!profile) return null;
  return {
    displayName: profile.displayName,
    email: profile.email,
    publicKey: profile.publicKey ?? undefined,
  };
};

export const getUserPublicKey = async (uid: string): Promise<string | null> => {
  const profile = await resolvePublicProfile(uid);
  return profile?.publicKey || null;
};

export const getUserByEmail = async (email: string): Promise<{ id: string; profile: UserProfile } | null> => {
  // Routed through the lookupUserByEmail server function — clients can no longer
  // query the /users collection by email (list is denied in sv.check_write).
  // The function returns only public fields, which is all any caller of this
  // helper consumes (publicKey / displayName / email).
  const result = await backendService.functions.call<{ email: string }, PublicProfile | null>(
    'lookupUserByEmail',
    { email }
  );
  if (!result) return null;
  return { id: result.uid, profile: result as unknown as UserProfile };
};

export const updateUserColumnVisibility = async (uid: string, columnVisibility: UserProfile['columnVisibility']) => {
  await backendService.users.update(uid, { columnVisibility });
};

export const updateUserViewMode = async (uid: string, viewMode: 'list' | 'grid') => {
  await backendService.users.update(uid, { viewMode });
};

export const createUserProfile = async (uid: string, data: UserProfile) => {
  console.log('🔄 createUserProfile: Starting operation...', {
    uid,
    hasEncryptedPrivateKey: !!data.encryptedPrivateKey,
    displayName: data.displayName
  });

  try {
    const normalizedData: Record<string, unknown> = stripServerOwnedFields({
      ...data,
      email: data.email.toLowerCase()
    });

    // Split private key material into the owner-only subcollection so new users
    // never have it in the shared-readable parent doc.
    const privateData: Partial<UserProfile> = {};
    for (const f of PRIVATE_KEY_FIELDS) {
      if (normalizedData[f] !== undefined) {
        (privateData as any)[f] = normalizedData[f];
        delete normalizedData[f];
      }
    }

    await backendService.documents.set('users', uid, normalizedData, { merge: true });
    if (Object.keys(privateData).length > 0) {
      await writePrivateKeyMaterial(uid, privateData);
    }

    // Invalidate cache so the next getUserProfile call fetches fresh data from the database,
    // especially important during account creation where the cache may hold a null entry.
    userProfileCache.delete(uid);
    
    console.log('✅ createUserProfile: Completed successfully');
    await new Promise(resolve => setTimeout(resolve, 100));
    
  } catch (error) {
    console.error('❌ createUserProfile: Failed:', error);
    throw error;
  }
};

export const ensureUserProfile = async (uid: string, email: string | null, displayName: string | null) => {
  console.log('🔍 ensureUserProfile: Checking if profile exists...', { uid, email, displayName });
  
  const maxRetries = 3;
  const retryDelays = [100, 500, 1000];
  
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const profile = await backendService.documents.get('users', uid);
      
      if (!profile) {
        console.log(`📝 ensureUserProfile: Creating new profile (attempt ${attempt + 1})...`);
        
        // CRITICAL: Never include publicKey or encryptedPrivateKey here.
        // These fields are set ONLY by createUserProfile / keyManagement.ts during explicit key generation.
        // Including them here (even undefined) risks overwriting or wiping them.
        const profileData: Partial<UserProfile> = {
          email: email ? email.toLowerCase() : 'unknown@example.com',
          displayName: displayName || email?.split('@')[0] || 'User',
          theme: 'dark',
          language: 'en',
          columnVisibility: {
            type: true,
            size: true,
            shared: true,
            created: true,
            modified: true,
            owner: true,
          },
          showPrintWarning: true,
        };
        
        // Defensive strip: ensure key fields are never written by ensureUserProfile,
        // regardless of how profileData was constructed above.
        delete (profileData as any).publicKey;
        delete (profileData as any).encryptedPrivateKey;
        
        await backendService.documents.set('users', uid, profileData, { merge: true });
        console.log('✅ ensureUserProfile: Profile created/merged successfully');
        return;
      } else {
        console.log('✅ ensureUserProfile: Profile already exists');
        return;
      }
    } catch (error: unknown) {
      const isPermissionError = error instanceof Error && 
        error.message.includes('Missing or insufficient permissions');
      
      if (isPermissionError && attempt < maxRetries) {
        const delay = retryDelays[attempt];
        console.warn(`⚠️ ensureUserProfile: Permission error on attempt ${attempt + 1}, retrying in ${delay}ms...`);
        await new Promise(resolve => setTimeout(resolve, delay));
        continue;
      }
      
      console.error('❌ ensureUserProfile: Error ensuring profile exists:', error);
      throw error;
    }
  }
};

export const updateUserProfile = async (uid: string, updates: Partial<UserProfile>) => {
  // Route private key material to the owner-only subcollection; everything else
  // to the parent doc. This keeps sensitive fields out of the shared-readable
  // /users/{uid} document while leaving all callers unchanged.
  const privateUpdates: Partial<UserProfile> = {};
  const parentUpdates: Partial<UserProfile> = {};
  for (const [key, value] of Object.entries(updates)) {
    if ((PRIVATE_KEY_FIELDS as readonly string[]).includes(key)) {
      (privateUpdates as any)[key] = value;
    } else {
      (parentUpdates as any)[key] = value;
    }
  }

  if (Object.keys(privateUpdates).length > 0) {
    await writePrivateKeyMaterial(uid, privateUpdates);
  }

  if (Object.keys(parentUpdates).length > 0) {
    const withEmail = parentUpdates.email
      ? { ...parentUpdates, email: parentUpdates.email.toLowerCase() }
      : parentUpdates;
    // Drop Cloud-Function-owned fields (see SERVER_OWNED_FIELDS). Exact-name
    // only — dotted paths like `biometricPromptDismissedDevices.<id>` are
    // legitimate client writes and must pass through untouched.
    const normalizedUpdates = stripServerOwnedFields(withEmail as Record<string, unknown>);
    if (Object.keys(normalizedUpdates).length > 0) {
      await backendService.users.update(uid, normalizedUpdates);
    }
  }

  userProfileCache.delete(uid);
};

export const updateUserRecents = async (uid: string, recentItems: UserProfile['recentItems']) => {
  await backendService.documents.update('users', uid, { recentItems });
};

export const getUserRecents = async (uid: string): Promise<UserProfile['recentItems']> => {
  const profile = await getUserProfile(uid);
  return profile?.recentItems || [];
};

export const createFolder = async (owner: string, name: string, parent: string | null, privateKeyHex: string) => {
  const { FolderEncryptionService } = await import('./services/folderEncryption');
  
  const encryptionResult = await FolderEncryptionService.encryptFolderForUser(
    name,
    owner,
    privateKeyHex
  );

  const folderDocument = FolderEncryptionService.createFolderDocument(
    owner,
    encryptionResult.encryptedMetadata,
    encryptionResult.encryptedKeys,
    parent
  );

  await backendService.documents.add('folders', folderDocument);
};

export const updateFolder = async (folderId: string, updates: Partial<Folder>) => {
  try {
    await backendService.documents.update('folders', folderId, updates);
    console.log('Folder updated successfully');
  } catch (error) {
    console.error('Error updating folder:', error);
    throw error;
  }
};

export const renameFolderWithEncryption = async (folderId: string, newName: string, userId: string) => {
  try {
    const { encryptData, encryptMetadata, bytesToHex } = await import('./crypto/quantumSafeCrypto');
    
    const userProfile = await getUserProfile(userId);
    if (!userProfile?.publicKey) {
      throw new Error('User public key not found. Cannot encrypt folder name.');
    }

    const hexToBytes = (hex: string) => {
      const bytes = new Uint8Array(hex.length / 2);
      for (let i = 0; i < hex.length; i += 2) {
        bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
      }
      return bytes;
    };

    const publicKey = hexToBytes(userProfile.publicKey);
    const metadataKey = crypto.getRandomValues(new Uint8Array(32));
    
    const encryptedKeyResult = await encryptData(metadataKey, publicKey);
    const encapsulatedKey = encryptedKeyResult.encapsulatedKey;
    const cipherText = encryptedKeyResult.ciphertext;
    
    const combinedKeyData = new Uint8Array(encapsulatedKey.length + cipherText.length);
    combinedKeyData.set(encapsulatedKey, 0);
    combinedKeyData.set(cipherText, encapsulatedKey.length);
    
    const encryptedMetadata = await encryptMetadata(
      { name: newName, size: '0' },
      metadataKey
    );

    await updateFolder(folderId, {
      name: encryptedMetadata.name,
      encryptedKeys: { [userId]: bytesToHex(combinedKeyData) },
    });
  } catch (error) {
    console.error('Error renaming folder with encryption:', error);
    throw error;
  }
};

export const deleteFolder = async (folderId: string) => {
  try {
    console.log(`Starting deletion of folder: ${folderId}`);
    await backendService.documents.delete('folders', folderId);
    console.log(`Successfully deleted folder: ${folderId}`);
  } catch (error) {
    console.error(`Error deleting folder ${folderId}:`, error);
    throw error;
  }
};

// Group management functions
const hexToBytes = (hex: string): Uint8Array => {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
  }
  return bytes;
};

const bytesToHex = (bytes: Uint8Array): string => {
  return Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
};

export const createGroup = async (owner: string, name: string, description: string, members: string[]) => {
  const ownerProfile = await getUserProfile(owner);
  if (!ownerProfile?.publicKey) {
    throw new Error('Owner public key not found. Cannot create encrypted group.');
  }

  const allMembers = [owner, ...members];
  const memberPublicKeys = [];
  
  for (const memberId of allMembers) {
    const profile = await getUserProfile(memberId);
    if (!profile?.publicKey) {
      console.warn(`Skipping member ${memberId}: no public key found`);
      continue;
    }
    memberPublicKeys.push({
      userId: memberId,
      publicKey: hexToBytes(profile.publicKey),
    });
  }

  if (memberPublicKeys.length === 0) {
    throw new Error('No valid public keys found for group members.');
  }

  const groupKey = crypto.getRandomValues(new Uint8Array(32));
  
  const { encryptedGroupData, memberKeys } = await encryptGroupData(
    { name, description, members },
    groupKey,
    memberPublicKeys
  );

  const newGroup: Group = {
    owner,
    name: encryptedGroupData.name,
    description: encryptedGroupData.description,
    members: encryptedGroupData.members,
    memberKeys,
    createdAt: backendService.utils.serverTimestamp(),
    updatedAt: backendService.utils.serverTimestamp(),
    isEncrypted: true,
  };
  
  const docId = await backendService.documents.add('groups', newGroup);
  return docId;
};

export const updateGroup = async (groupId: string, updates: Partial<Group>) => {
  try {
    const existingGroup = await backendService.documents.get('groups', groupId) as Group | null;
    
    if (!existingGroup) {
      throw new Error('Group not found');
    }
    
    let finalUpdates = { ...updates };
    
    if (existingGroup.isEncrypted && (updates.name || updates.description || updates.members)) {
      const ownerProfile = await getUserProfile(existingGroup.owner);
      if (!ownerProfile?.publicKey) {
        throw new Error('Owner public key not found. Cannot update encrypted group.');
      }
      
      const currentMembers = typeof existingGroup.members === 'string' 
        ? JSON.parse(existingGroup.members)
        : Array.isArray(existingGroup.members) 
          ? existingGroup.members
          : [];
      
      const updatedMembers = updates.members || currentMembers;
      const allMembers = [existingGroup.owner, ...updatedMembers];
      
      const memberPublicKeys = [];
      for (const memberId of allMembers) {
        const profile = await getUserProfile(memberId);
        if (profile?.publicKey) {
          memberPublicKeys.push({
            userId: memberId,
            publicKey: hexToBytes(profile.publicKey),
          });
        }
      }
      
      const groupKey = crypto.getRandomValues(new Uint8Array(32));
      
      const groupData = {
        name: typeof updates.name === 'string' ? updates.name : 
              (typeof existingGroup.name === 'object' ? '' : existingGroup.name as string),
        description: typeof updates.description === 'string' ? updates.description :
                    (typeof existingGroup.description === 'object' ? '' : existingGroup.description as string || ''),
        members: updatedMembers,
      };
      
      const { encryptedGroupData, memberKeys } = await encryptGroupData(
        groupData,
        groupKey,
        memberPublicKeys
      );
      
      finalUpdates = {
        name: encryptedGroupData.name,
        description: encryptedGroupData.description,
        members: encryptedGroupData.members,
        memberKeys,
      };
    }
    
    await backendService.documents.update('groups', groupId, { 
      ...finalUpdates, 
      updatedAt: backendService.utils.serverTimestamp() 
    });
    console.log('Group updated successfully');
  } catch (error) {
    console.error('Error updating group:', error);
    throw error;
  }
};

export const deleteGroup = async (groupId: string) => {
  await backendService.documents.delete('groups', groupId);
};

export const getUserGroups = async (uid: string, userPrivateKey?: Uint8Array): Promise<Group[]> => {
  console.log('🔍 getUserGroups called for uid:', uid, 'hasPrivateKey:', !!userPrivateKey);
  
  try {
    const groupsData = await backendService.query.get('groups', [
      { type: 'where', field: 'owner', operator: '==', value: uid }
    ]);
    console.log('✅ getDocs succeeded, found', groupsData.length, 'groups');
    
    const groups = groupsData as Group[];
    
    const decryptedGroups = [];
    for (const group of groups) {
      if (group.isEncrypted) {
        try {
          const decrypted = await decryptGroupForUser(group, uid, userPrivateKey);
          decryptedGroups.push(decrypted);
        } catch (error) {
          console.error(`Failed to decrypt group ${group.id}:`, error);
          decryptedGroups.push({ 
            ...group, 
            name: userPrivateKey ? '[Encrypted - Cannot Decrypt]' : '[Encrypted - Login Required]', 
            members: [],
            description: userPrivateKey ? '[Encrypted - Cannot Decrypt]' : '[Encrypted - Login Required]'
          });
        }
      } else {
        decryptedGroups.push(group);
      }
    }
    
    return decryptedGroups;
  } catch (error: any) {
    console.error('❌ failed to fetch user groups:', error);
    if (error?.code === 'permission-denied') {
      console.warn('⚠️ Permission denied fetching user groups, returning empty array');
      return [];
    }
    throw error;
  }
};

export const getAllFoldersForUser = async (uid: string): Promise<Folder[]> => {
  const folders = await backendService.query.get('folders', [
    { type: 'where', field: 'owner', operator: '==', value: uid }
  ]);
  return folders as Folder[];
};

export const getAllAccessibleFoldersForUser = async (uid: string): Promise<Folder[]> => {
  // Get folders owned by the user
  const ownedFolders = await backendService.query.get('folders', [
    { type: 'where', field: 'owner', operator: '==', value: uid }
  ]);

  // Get folders shared with the user
  const sharedFolders = await backendService.query.get('folders', [
    { type: 'where', field: 'sharedWith', operator: 'array-contains', value: uid }
  ]);

  // Combine and deduplicate
  const allFolders = [...ownedFolders, ...sharedFolders];
  const uniqueFolders = Array.from(
    new Map(allFolders.map(folder => [folder.id, folder])).values()
  );

  return uniqueFolders as Folder[];
};

export const getAllFilesInFolder = async (folderId: string | null, userId: string): Promise<any[]> => {
  const files = await backendService.query.get('files', [
    { type: 'where', field: 'sharedWith', operator: 'array-contains', value: userId }
  ]);
  
  return files.filter((file: any) => {
    if (file.userFolders && typeof file.userFolders === 'object') {
      return file.userFolders[userId] === folderId;
    }
    return file.parent === folderId;
  });
};

export const subscribeToFilesInFolder = (
  folderId: string | null, 
  userId: string, 
  onUpdate: (files: any[]) => void,
  onError?: (error: Error) => void
): (() => void) => {
  try {
    return backendService.query.subscribePath('files', [
      { type: 'where', field: 'sharedWith', operator: 'array-contains', value: userId }
    ], (files) => {
      const filteredFiles = files.filter((file: any) => {
        if (file.userFolders && typeof file.userFolders === 'object') {
          return file.userFolders[userId] === folderId;
        }
        return file.parent === folderId;
      });
      onUpdate(filteredFiles);
    });
  } catch (error: any) {
    console.error('Error in files subscription:', error);
    if (onError) onError(error);
    return () => {};
  }
};

export const getSubfolders = async (parentId: string | null, ownerUid: string): Promise<Folder[]> => {
  const folders = await backendService.query.get('folders', [
    { type: 'where', field: 'owner', operator: '==', value: ownerUid },
    { type: 'where', field: 'parent', operator: '==', value: parentId }
  ]);
  return folders as Folder[];
};

export const getAllFilesRecursively = async (folderId: string | null, userId: string): Promise<any[]> => {
  const allFiles: any[] = [];
  
  const files = await getAllFilesInFolder(folderId, userId);
  allFiles.push(...files);
  
  const subfolders = await getSubfolders(folderId, userId);
  for (const subfolder of subfolders) {
    const subFiles = await getAllFilesRecursively(subfolder.id!, userId);
    allFiles.push(...subFiles);
  }
  
  return allFiles;
};

export const shareFolder = async (
  folderId: string,
  sharedWithUids: string[],
  ownerUserId: string,
  ownerPrivateKey: string,
  recipientUserFolders?: { [uid: string]: string | null },
  // ACL (v1.1.0): level to grant new recipients. Only the folder's actual owner
  // may write the permissions map (rules forbid a non-owner full sharer from
  // touching it); for a non-owner sharer this is ignored and recipients default
  // to 'read'. `sharerUserId` distinguishes a re-share by a full user from an
  // owner share when they differ from ownerUserId.
  level: 'read' | 'write' | 'full' = 'read',
  sharerUserId?: string
) => {
  // Get the folder to share
  const folder = await backendService.documents.get('folders', folderId);
  if (!folder) {
    throw new Error('Folder not found');
  }

  // Decrypt the folder's metadata key using the owner's private key
  const { decryptData, encryptData, hexToBytes, bytesToHex } = await import('./crypto/quantumSafeCrypto');

  const ownerEncryptedKey = folder.encryptedKeys?.[ownerUserId];
  if (!ownerEncryptedKey) {
    throw new Error('Owner encrypted key not found for folder');
  }

  const ownerKeyData = hexToBytes(ownerEncryptedKey);
  const ownerIv = ownerKeyData.slice(0, 12);
  const ownerEncapsulatedKey = ownerKeyData.slice(12, 12 + 1088);
  const ownerCiphertext = ownerKeyData.slice(12 + 1088);
  const ownerPrivateKeyBytes = hexToBytes(ownerPrivateKey);

  const folderKey = await decryptData(
    { iv: ownerIv, encapsulatedKey: ownerEncapsulatedKey, ciphertext: ownerCiphertext },
    ownerPrivateKeyBytes
  );

  // Encrypt the folder key for each new recipient using their public key
  const updatedEncryptedKeys = { ...(folder.encryptedKeys || {}) };

  await Promise.all(sharedWithUids.map(async (uid) => {
    if (updatedEncryptedKeys[uid]) return; // already has a key

    const profile = await getUserProfile(uid);
    if (!profile?.publicKey) {
      console.warn(`No public key for user ${uid}, skipping folder key encryption`);
      return;
    }

    const recipientPublicKey = hexToBytes(profile.publicKey);
    const encryptedKeyResult = await encryptData(folderKey, recipientPublicKey);
    const combined = new Uint8Array(
      encryptedKeyResult.iv.length +
      encryptedKeyResult.encapsulatedKey.length +
      encryptedKeyResult.ciphertext.length
    );
    combined.set(encryptedKeyResult.iv, 0);
    combined.set(encryptedKeyResult.encapsulatedKey, encryptedKeyResult.iv.length);
    combined.set(encryptedKeyResult.ciphertext, encryptedKeyResult.iv.length + encryptedKeyResult.encapsulatedKey.length);
    updatedEncryptedKeys[uid] = bytesToHex(combined);
  }));

  // Update folder with new shared users
  const currentSharedWith = folder.sharedWith || [];
  const updatedSharedWith = [...new Set([...currentSharedWith, ...sharedWithUids])];

  // Initialize userFolders for new users using provided mapping or default to root
  const userFolders = { ...(folder.userFolders || {}) };
  sharedWithUids.forEach(uid => {
    if (!(uid in userFolders)) {
      userFolders[uid] = recipientUserFolders?.[uid] ?? null;
    }
  });

  const folderUpdate: Partial<Folder> = {
    sharedWith: updatedSharedWith,
    userFolders,
    encryptedKeys: updatedEncryptedKeys,
  };

  // ACL (v1.1.0): only the folder OWNER may set permission levels. When a full
  // (non-owner) user re-shares, we must NOT write permissions — the rules reject
  // it and recipients default to 'read'.
  const actualSharer = sharerUserId ?? ownerUserId;
  const isOwnerSharing = folder.owner === actualSharer;
  if (isOwnerSharing && level !== 'read') {
    const permissions: { [uid: string]: 'read' | 'write' | 'full' } = { ...(folder.permissions || {}) };
    for (const uid of sharedWithUids) {
      permissions[uid] = level;
    }
    folderUpdate.permissions = permissions;
  }

  await backendService.documents.update('folders', folderId, folderUpdate);
};

export const getFolderSharingPermissions = async (folderId: string | null): Promise<string[]> => {
  if (!folderId) return [];

  try {
    // getDoc for a folder that isn't in the offline cache can reject; treat any
    // failure as "no folder sharing" so creating a file offline never hangs on
    // this lookup (it just falls back to the file's own sharedWith).
    const folder = await backendService.documents.get('folders', folderId);
    if (!folder || !folder.sharedWith) return [];
    return folder.sharedWith;
  } catch (err) {
    console.warn('getFolderSharingPermissions: folder read failed (offline?), continuing without folder sharing:', err);
    return [];
  }
};

export const encryptGroupData = async (
  groupData: { name: string; description: string; members: string[] },
  groupKey: Uint8Array,
  memberPublicKeys: { userId: string; publicKey: Uint8Array }[]
): Promise<{
  encryptedGroupData: {
    name: { ciphertext: string; nonce: string };
    description: { ciphertext: string; nonce: string };
    members: { ciphertext: string; nonce: string };
  };
  memberKeys: { [userId: string]: string };
}> => {
  const { encryptData } = await import('./crypto/quantumSafeCrypto');
  
  const nameNonce = crypto.getRandomValues(new Uint8Array(12));
  const descNonce = crypto.getRandomValues(new Uint8Array(12));
  const membersNonce = crypto.getRandomValues(new Uint8Array(12));
  
  const aesKey = await crypto.subtle.importKey(
    'raw',
    groupKey,
    { name: 'AES-GCM' },
    false,
    ['encrypt']
  );
  
  const nameData = new TextEncoder().encode(groupData.name);
  const encryptedName = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nameNonce },
    aesKey,
    nameData
  );
  
  const descData = new TextEncoder().encode(groupData.description);
  const encryptedDesc = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: descNonce },
    aesKey,
    descData
  );
  
  const membersData = new TextEncoder().encode(JSON.stringify(groupData.members));
  const encryptedMembers = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: membersNonce },
    aesKey,
    membersData
  );
  
  const memberKeys: { [userId: string]: string } = {};
  
  for (const { userId, publicKey } of memberPublicKeys) {
    const encryptedKey = await encryptData(groupKey, publicKey);
    const keyData = new Uint8Array(
      encryptedKey.iv.length + encryptedKey.encapsulatedKey.length + encryptedKey.ciphertext.length
    );
    keyData.set(encryptedKey.iv, 0);
    keyData.set(encryptedKey.encapsulatedKey, encryptedKey.iv.length);
    keyData.set(encryptedKey.ciphertext, encryptedKey.iv.length + encryptedKey.encapsulatedKey.length);
    memberKeys[userId] = bytesToHex(keyData);
  }
  
  return {
    encryptedGroupData: {
      name: {
        ciphertext: bytesToHex(new Uint8Array(encryptedName)),
        nonce: bytesToHex(nameNonce),
      },
      description: {
        ciphertext: bytesToHex(new Uint8Array(encryptedDesc)),
        nonce: bytesToHex(descNonce),
      },
      members: {
        ciphertext: bytesToHex(new Uint8Array(encryptedMembers)),
        nonce: bytesToHex(membersNonce),
      },
    },
    memberKeys,
  };
};

export const decryptGroupForUser = async (
  group: Group, 
  userId: string,
  userPrivateKey?: Uint8Array
): Promise<Group> => {
  if (!group.isEncrypted || !group.memberKeys?.[userId]) {
    return group;
  }
  
  if (!userPrivateKey) {
    return {
      ...group,
      name: '[Encrypted - Login Required]',
      description: '[Encrypted - Login Required]',
      members: [],
    };
  }
  
  try {
    const { decryptData } = await import('./crypto/quantumSafeCrypto');
    
    const encryptedGroupKey = hexToBytes(group.memberKeys[userId]);
    
    if (encryptedGroupKey.length < 12 + 1088) {
      console.error(`Invalid encrypted group key format.`);
      throw new Error('Invalid encrypted group key format');
    }
    
    const iv = encryptedGroupKey.slice(0, 12);
    const encapsulatedKey = encryptedGroupKey.slice(12, 12 + 1088);
    const ciphertext = encryptedGroupKey.slice(12 + 1088);
    
    const groupKey = await decryptData(
      { iv, encapsulatedKey, ciphertext },
      userPrivateKey
    );
    
    const decryptedGroup = await decryptGroupDataWithKey(group, groupKey);
    return decryptedGroup;
    
  } catch (error) {
    console.error('Error decrypting group:', error);
    throw error;
  }
};

export const decryptGroupDataWithKey = async (group: Group, groupKey: Uint8Array): Promise<Group> => {
  if (!group.isEncrypted) {
    return group;
  }
  
  const aesKey = await crypto.subtle.importKey(
    'raw',
    groupKey,
    { name: 'AES-GCM' },
    false,
    ['decrypt']
  );
  
  let name = '';
  if (typeof group.name === 'object') {
    const nameNonce = hexToBytes(group.name.nonce);
    const nameCiphertext = hexToBytes(group.name.ciphertext);
    const decryptedName = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nameNonce },
      aesKey,
      nameCiphertext
    );
    name = new TextDecoder().decode(decryptedName);
  }
  
  let description = '';
  if (typeof group.description === 'object') {
    const descNonce = hexToBytes(group.description.nonce);
    const descCiphertext = hexToBytes(group.description.ciphertext);
    const decryptedDesc = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: descNonce },
      aesKey,
      descCiphertext
    );
    description = new TextDecoder().decode(decryptedDesc);
  }
  
  let members: string[] = [];
  if (typeof group.members === 'object' && 'nonce' in group.members && 'ciphertext' in group.members) {
    const membersNonce = hexToBytes(group.members.nonce);
    const membersCiphertext = hexToBytes(group.members.ciphertext);
    const decryptedMembers = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: membersNonce },
      aesKey,
      membersCiphertext
    );
    members = JSON.parse(new TextDecoder().decode(decryptedMembers));
  } else if (Array.isArray(group.members)) {
    members = group.members;
  }
  
  return {
    ...group,
    name,
    description,
    members,
  };
};

export const migrateGroupToEncrypted = async (groupId: string): Promise<void> => {
  try {
    const group = await backendService.documents.get('groups', groupId) as Group | null;
    
    if (!group) {
      throw new Error('Group not found');
    }
    
    if (group.isEncrypted) {
      console.log(`Group ${groupId} is already encrypted`);
      return;
    }
    
    const ownerProfile = await getUserProfile(group.owner);
    if (!ownerProfile?.publicKey) {
      throw new Error('Owner public key not found. Cannot encrypt group.');
    }
    
    const allMembers = [group.owner, ...group.members as string[]];
    const memberPublicKeys = [];
    
    for (const memberId of allMembers) {
      const profile = await getUserProfile(memberId);
      if (profile?.publicKey) {
        memberPublicKeys.push({
          userId: memberId,
          publicKey: hexToBytes(profile.publicKey),
        });
      }
    }
    
    if (memberPublicKeys.length === 0) {
      throw new Error('No valid public keys found for group members.');
    }
    
    const groupKey = crypto.getRandomValues(new Uint8Array(32));
    
    const { encryptedGroupData, memberKeys } = await encryptGroupData(
      {
        name: group.name as string,
        description: group.description as string || '',
        members: group.members as string[],
      },
      groupKey,
      memberPublicKeys
    );
    
    await backendService.documents.update('groups', groupId, {
      name: encryptedGroupData.name,
      description: encryptedGroupData.description,
      members: encryptedGroupData.members,
      memberKeys,
      isEncrypted: true,
      updatedAt: backendService.utils.serverTimestamp(),
    });
    
    console.log(`Successfully migrated group ${groupId} to encrypted format`);
    
  } catch (error) {
    console.error(`Failed to migrate group ${groupId}:`, error);
    throw error;
  }
};

export const migrateAllUserGroupsToEncrypted = async (userId: string): Promise<void> => {
  try {
    const groups = await backendService.query.get('groups', [
      { type: 'where', field: 'owner', operator: '==', value: userId },
      { type: 'where', field: 'isEncrypted', operator: '!=', value: true }
    ]);
    
    for (const group of groups) {
      try {
        await migrateGroupToEncrypted(group.id);
      } catch (error) {
        console.error(`Failed to migrate group ${group.id}:`, error);
      }
    }
    
    console.log(`Migration completed for user ${userId}`);
  } catch (error) {
    console.error(`Failed to migrate groups for user ${userId}:`, error);
    throw error;
  }
};

// Archive management functions

/**
 * Archives a file for the given user (adds uid to archivedBy array).
 * Per-user: archiving a shared file only affects the archiving user's view.
 */
export const archiveFile = async (fileId: string, uid: string): Promise<void> => {
  const file = await backendService.documents.get('files', fileId);
  if (!file) throw new Error('File not found');

  const current: string[] = file.archivedBy || [];
  if (!current.includes(uid)) {
    await backendService.documents.update('files', fileId, {
      archivedBy: [...current, uid],
    });
  }
};

/**
 * Restores a file from archive for the given user (removes uid from archivedBy array).
 */
export const unarchiveFile = async (fileId: string, uid: string): Promise<void> => {
  const file = await backendService.documents.get('files', fileId);
  if (!file) throw new Error('File not found');

  const current: string[] = file.archivedBy || [];
  await backendService.documents.update('files', fileId, {
    archivedBy: current.filter((id: string) => id !== uid),
  });
};

/**
 * Archives a folder and all files/subfolders within it for the given user.
 * Recursively stamps archivedBy on each item.
 */
export const archiveFolder = async (folderId: string, uid: string): Promise<void> => {
  // Archive the folder itself
  const folder = await backendService.documents.get('folders', folderId);
  if (folder) {
    const current: string[] = folder.archivedBy || [];
    if (!current.includes(uid)) {
      await backendService.documents.update('folders', folderId, {
        archivedBy: [...current, uid],
      });
    }
  }

  // Archive all files in the folder
  const files = await backendService.query.get('files', [
    { type: 'where', field: 'owner', operator: '==', value: uid },
  ]);

  const folderFiles = files.filter((f: any) => {
    if (f.userFolders && typeof f.userFolders === 'object') {
      return f.userFolders[uid] === folderId;
    }
    return f.parent === folderId;
  });

  for (const file of folderFiles) {
    const current: string[] = file.archivedBy || [];
    if (!current.includes(uid)) {
      await backendService.documents.update('files', file.id, {
        archivedBy: [...current, uid],
      });
    }
  }

  // Recurse into subfolders
  const subfolders = await backendService.query.get('folders', [
    { type: 'where', field: 'owner', operator: '==', value: uid },
    { type: 'where', field: 'parent', operator: '==', value: folderId },
  ]);

  for (const subfolder of subfolders) {
    await archiveFolder(subfolder.id, uid);
  }
};

/**
 * Restores a folder and all files/subfolders within it from archive for the given user.
 */
export const unarchiveFolder = async (folderId: string, uid: string): Promise<void> => {
  // Unarchive the folder itself
  const folder = await backendService.documents.get('folders', folderId);
  if (folder) {
    const current: string[] = folder.archivedBy || [];
    await backendService.documents.update('folders', folderId, {
      archivedBy: current.filter((id: string) => id !== uid),
    });
  }

  // Unarchive all files in the folder
  const files = await backendService.query.get('files', [
    { type: 'where', field: 'owner', operator: '==', value: uid },
  ]);

  const folderFiles = files.filter((f: any) => {
    if (f.userFolders && typeof f.userFolders === 'object') {
      return f.userFolders[uid] === folderId;
    }
    return f.parent === folderId;
  });

  for (const file of folderFiles) {
    const current: string[] = file.archivedBy || [];
    await backendService.documents.update('files', file.id, {
      archivedBy: current.filter((id: string) => id !== uid),
    });
  }

  // Recurse into subfolders
  const subfolders = await backendService.query.get('folders', [
    { type: 'where', field: 'owner', operator: '==', value: uid },
    { type: 'where', field: 'parent', operator: '==', value: folderId },
  ]);

  for (const subfolder of subfolders) {
    await unarchiveFolder(subfolder.id, uid);
  }
};

/**
 * Get all archived files for a user (owned + shared that the user has archived).
 *
 * Queries by owner / sharedWith — the access-bearing fields — and filters on
 * archivedBy client-side. It must NOT query by archivedBy alone: archivedBy is
 * not cleared when a user is unshared, so sv.check_write no longer authorizes
 * an archivedBy-keyed list (it let a revoked user keep listing the file doc).
 */
export const getArchivedFiles = async (uid: string): Promise<any[]> => {
  const [owned, shared] = await Promise.all([
    backendService.query.get('files', [
      { type: 'where', field: 'owner', operator: '==', value: uid },
    ]),
    backendService.query.get('files', [
      { type: 'where', field: 'sharedWith', operator: 'array-contains', value: uid },
    ]),
  ]);

  const byId = new Map<string, any>();
  for (const f of [...owned, ...shared] as any[]) {
    if (f?.id && !byId.has(f.id)) byId.set(f.id, f);
  }

  return [...byId.values()].filter(
    (f: any) =>
      Array.isArray(f.archivedBy) &&
      f.archivedBy.includes(uid) &&
      f.fileType !== 'attachment'
  );
};

/**
 * Get all archived folders for a user.
 */
export const getArchivedFolders = async (uid: string): Promise<Folder[]> => {
  const folders = await backendService.query.get('folders', [
    { type: 'where', field: 'owner', operator: '==', value: uid },
    { type: 'where', field: 'archivedBy', operator: 'array-contains', value: uid },
  ]);
  return folders as Folder[];
};

export const subscribeToUserProfile = (uid: string, callback: (profile: UserProfile | null) => void): () => void => {
  return backendService.realtime.subscribeToDocument('users', uid, (data) => {
    if (data && typeof data === 'object') {
      callback({ ...data } as unknown as UserProfile);
    } else {
      callback(null);
    }
  });
};
