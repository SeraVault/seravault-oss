/**
 * Access-control model for shared files and folders (v1.1.0).
 *
 * Permission levels live in a `permissions` map on the file/folder document:
 *   permissions: { [uid]: 'read' | 'write' | 'full' }
 *
 * The owner is IMPLICIT — never listed in `permissions` — and always has full
 * authority (edit, re-share any level, delete, transfer ownership).
 *
 * A shared user with NO entry defaults to READ. This grandfathers every
 * pre-1.1.0 share (which had no `permissions` map) as read-only, with no data
 * migration. The database rules apply the same default, so client and server
 * agree.
 *
 * IMPORTANT: this module is the single source of truth for the model. The rules
 * in sv.check_write mirror it exactly — keep them in sync. The client checks
 * here are for UX (hide/disable affordances); the RULES are the real boundary.
 */

export type PermissionLevel = 'read' | 'write' | 'full';

/** Effective level including ownership. 'none' = no access at all. */
export type EffectiveLevel = 'owner' | PermissionLevel | 'none';

/** Ordering for comparisons: higher number = more capability. */
const RANK: Record<EffectiveLevel, number> = {
  none: 0,
  read: 1,
  write: 2,
  full: 3,
  owner: 4,
};

export const PERMISSION_LEVELS: PermissionLevel[] = ['read', 'write', 'full'];

/** Minimal shape this module needs from a file/folder document. */
export interface AclResource {
  owner: string;
  sharedWith?: string[];
  permissions?: Record<string, PermissionLevel>;
}

/**
 * The caller's effective level on a resource. Mirrors aclLevel() in
 * sv.check_write: owner is implicit; a shared user missing from `permissions`
 * defaults to 'read'; a non-shared user is 'none'.
 */
export function effectiveLevel(resource: AclResource, uid: string): EffectiveLevel {
  if (!uid) return 'none';
  if (resource.owner === uid) return 'owner';
  if (!resource.sharedWith?.includes(uid)) return 'none';
  return resource.permissions?.[uid] ?? 'read';
}

/** Can decrypt/read: anyone with access (has the key), i.e. not 'none'. */
export function canRead(resource: AclResource, uid: string): boolean {
  return RANK[effectiveLevel(resource, uid)] >= RANK.read;
}

/** Can edit content/metadata: write, full, or owner. */
export function canWrite(resource: AclResource, uid: string): boolean {
  return RANK[effectiveLevel(resource, uid)] >= RANK.write;
}

/** Can re-share (add recipients): full or owner. */
export function canShare(resource: AclResource, uid: string): boolean {
  return RANK[effectiveLevel(resource, uid)] >= RANK.full;
}

/** Can delete the document outright: owner only. */
export function canDelete(resource: AclResource, uid: string): boolean {
  return effectiveLevel(resource, uid) === 'owner';
}

/** Can transfer ownership: owner only. */
export function canTransferOwnership(resource: AclResource, uid: string): boolean {
  return effectiveLevel(resource, uid) === 'owner';
}

/**
 * Which levels the caller may GRANT to others.
 * - Owner may grant any level (read/write/full).
 * - A full (non-owner) user may grant read only — the rules forbid a full user
 *   from writing the permissions map at all, so anyone they add lands at the
 *   default (read). Granting write/full requires the owner.
 * - Everyone else may grant nothing.
 */
export function grantableLevels(resource: AclResource, uid: string): PermissionLevel[] {
  const lvl = effectiveLevel(resource, uid);
  if (lvl === 'owner') return ['read', 'write', 'full'];
  if (lvl === 'full') return ['read'];
  return [];
}

/** Human-readable label for a level (UI + i18n key suffix). */
export function levelLabel(level: PermissionLevel): string {
  switch (level) {
    case 'read': return 'Read only';
    case 'write': return 'Can edit';
    case 'full': return 'Full control';
  }
}
