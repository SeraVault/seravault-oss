/**
 * ACL mutation operations (v1.1.0): changing a user's permission level and
 * transferring ownership. These are the database-writing counterparts to the
 * pure helpers in permissions.ts.
 *
 * Authorization is enforced by sv.check_write — these functions build the
 * correct write; the rules reject an unauthorized one. We still guard on the
 * client for a clear error and to avoid a pointless round-trip.
 */
import { updateFile, type FileData } from '../files';
import { updateFolder, type Folder } from '../database';
import {
  effectiveLevel,
  canTransferOwnership,
  type PermissionLevel,
} from './permissions';

export type AclKind = 'file' | 'folder';

/** Dispatch the right updater for a file vs folder. */
function updateDoc(kind: AclKind, id: string, data: Record<string, unknown>): Promise<void> {
  return kind === 'file'
    ? updateFile(id, data as Partial<FileData>)
    : updateFolder(id, data as Partial<Folder>);
}

/**
 * Set (or change) a shared user's permission level. OWNER ONLY — only the owner
 * may write the permissions map to a level other than the read default (the
 * rules forbid non-owners from touching permissions).
 *
 * @throws if the caller is not the owner, or the target isn't shared.
 */
export async function setPermissionLevel(
  kind: AclKind,
  resource: FileData | Folder,
  callerUid: string,
  targetUid: string,
  level: PermissionLevel,
): Promise<void> {
  if (resource.owner !== callerUid) {
    throw new Error('Only the owner can change permission levels.');
  }
  if (targetUid === resource.owner) {
    throw new Error('The owner already has full control and is not listed in permissions.');
  }
  if (!resource.sharedWith?.includes(targetUid)) {
    throw new Error('That user is not shared on this item.');
  }

  const permissions = { ...(resource.permissions ?? {}) };
  if (level === 'read') {
    // 'read' is the implicit default — drop the explicit entry to keep the map
    // minimal. (Both an absent entry and 'read' resolve to read.)
    delete permissions[targetUid];
  } else {
    permissions[targetUid] = level;
  }

  await updateDoc(kind, resource.id!, { permissions });
}

/**
 * Transfer ownership to another user. OWNER ONLY. The new owner must already be
 * a shared recipient (so they hold the wrapped key). The previous owner is kept
 * as a shared user; `keepFormerOwnerAsFull` controls whether they retain full
 * control (default) or drop to read.
 *
 * Note on E2E: no re-encryption is needed — the new owner already has the file
 * key via encryptedKeys. Ownership is an authorization attribute, not a crypto
 * one. The previous owner keeps their key entry (still in encryptedKeys).
 *
 * @throws if the caller is not the owner, or the target isn't a shared recipient.
 */
export async function transferOwnership(
  kind: AclKind,
  resource: FileData | Folder,
  callerUid: string,
  newOwnerUid: string,
  keepFormerOwnerAsFull = true,
): Promise<void> {
  if (!canTransferOwnership(resource, callerUid)) {
    throw new Error('Only the owner can transfer ownership.');
  }
  if (newOwnerUid === resource.owner) {
    throw new Error('That user is already the owner.');
  }
  if (!resource.sharedWith?.includes(newOwnerUid)) {
    // They must hold the key already; the UI should share to them first.
    throw new Error('The new owner must already have access to this item.');
  }

  const permissions = { ...(resource.permissions ?? {}) };
  // The new owner becomes implicit owner — remove any explicit permissions entry.
  delete permissions[newOwnerUid];
  // The former owner becomes a normal shared user; record their new level.
  if (keepFormerOwnerAsFull) {
    permissions[callerUid] = 'full';
  } else {
    delete permissions[callerUid]; // defaults to read
  }

  // Ensure the former owner stays in sharedWith so they keep access + key.
  const sharedWith = resource.sharedWith?.includes(callerUid)
    ? resource.sharedWith
    : [...(resource.sharedWith ?? []), callerUid];

  await updateDoc(kind, resource.id!, {
    owner: newOwnerUid,
    sharedWith,
    permissions,
  });
}

/** Convenience: the caller's effective level, re-exported for callers. */
export { effectiveLevel };
