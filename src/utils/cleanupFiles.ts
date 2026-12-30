// @ts-nocheck
/**
 * Utility script to clean up files with invalid metadata format
 * This removes files that were uploaded before the nonce fix
 */

import { backendService } from '../backend/BackendService';
import { FileAccessService } from '../services/fileAccess';
import { isFormFile } from './formFiles';
import { decryptMetadata } from '../crypto/quantumSafeCrypto';
import { getOrDecryptFileKey } from '../services/fileKeyCache';

export interface FileToDelete {
  id: string;
  storagePath: string;
  owner: string;
  name: any;
  size: any;
}

/**
 * Check if a file has invalid metadata (empty nonce or old format)
 */
function hasInvalidMetadata(fileData: any): boolean {
  const name = fileData.name;
  const size = fileData.size;
  
  // If it's an object but has empty nonce, it's invalid
  if (typeof name === 'object' && name.nonce === '') {
    return true;
  }
  
  if (typeof size === 'object' && size.nonce === '') {
    return true;
  }
  
  // If it has the old salt format, it's also invalid for files
  if (typeof name === 'object' && 'salt' in name) {
    return true;
  }
  
  if (typeof size === 'object' && 'salt' in size) {
    return true;
  }
  
  return false;
}

/**
 * Get all files with invalid metadata
 */
export async function getFilesWithInvalidMetadata(userUid: string): Promise<FileToDelete[]> {
  const files = await backendService.query.get('files', [
    { type: 'where', field: 'owner', operator: '==', value: userUid },
    { type: 'limit', limitValue: 1000 }
  ]);
  
  const invalidFiles: FileToDelete[] = [];
  
  files.forEach((data) => {
    if (hasInvalidMetadata(data)) {
      invalidFiles.push({
        id: data.id!,
        storagePath: data.storagePath,
        owner: data.owner,
        name: data.name,
        size: data.size,
      });
    }
  });
  
  return invalidFiles;
}

/**
 * Delete a single file from both the database and Storage
 */
export async function deleteFile(file: FileToDelete): Promise<void> {
  try {
    // Delete from the database
    await backendService.documents.delete('files', file.id);
    
    // Delete from Storage
    if (file.storagePath) {
      await backendService.storage.delete(file.storagePath);
    }
    
    console.log(`Successfully deleted file ${file.id} (${file.storagePath})`);
  } catch (error) {
    console.error(`Failed to delete file ${file.id}:`, error);
    throw error;
  }
}

/**
 * Delete all files with invalid metadata for a user
 */
export async function cleanupInvalidFiles(userUid: string): Promise<void> {
  console.log(`Starting cleanup for user ${userUid}...`);
  
  const invalidFiles = await getFilesWithInvalidMetadata(userUid);
  
  if (invalidFiles.length === 0) {
    console.log('No files with invalid metadata found.');
    return;
  }
  
  console.log(`Found ${invalidFiles.length} files with invalid metadata:`);
  invalidFiles.forEach((file, index) => {
    console.log(`  ${index + 1}. ${file.id} - Name type: ${typeof file.name}, Size type: ${typeof file.size}`);
  });
  
  console.log('Deleting files...');
  
  for (const file of invalidFiles) {
    try {
      await deleteFile(file);
    } catch (error) {
      console.error(`Failed to delete file ${file.id}, continuing...`);
    }
  }
  
  console.log(`Cleanup completed. Deleted ${invalidFiles.length} files.`);
}

/**
 * Get count of files with invalid metadata (for checking before cleanup)
 */
export async function countInvalidFiles(userUid: string): Promise<number> {
  const invalidFiles = await getFilesWithInvalidMetadata(userUid);
  return invalidFiles.length;
}

const SCAN_LIMIT = 5000;

async function queryAllFiles(field: string, operator: string, userId: string): Promise<any[]> {
  const files = await backendService.query.get('files', [
    { type: 'where', field, operator, value: userId },
    { type: 'limit', limitValue: SCAN_LIMIT }
  ], true);
  if (files.length >= SCAN_LIMIT) {
    throw new Error('Too many files to check safely. Nothing was deleted.');
  }
  return files;
}

/** Both the shared name and the user's own rename: either may carry ".form". */
async function decryptNames(file: any, userId: string, privateKey: string): Promise<string[]> {
  const encrypted = [file.name, file.userNames?.[userId]].filter(Boolean);
  if (encrypted.every(name => typeof name === 'string')) return encrypted;
  const fileKey = await getOrDecryptFileKey(file.encryptedKeys[userId], privateKey);
  return Promise.all(encrypted.map(name => (typeof name === 'string' ? name : decryptMetadata(name, fileKey))));
}

/**
 * Work out which of the user's attachments no form refers to.
 *
 * The result is used to DELETE files, so this fails closed: if any file that
 * could be a form cannot be read, it throws rather than reporting that file's
 * attachments as orphaned. A form counts as referring to an attachment when the
 * attachment's id appears anywhere in its contents, whichever field holds it.
 */
async function findOrphanedAttachments(userId: string, privateKey: string) {
  const owned = await queryAllFiles('owner', '==', userId);
  const attachments = owned.filter(file => file.fileType === 'attachment');
  // The user may have added attachments to a form someone else owns.
  const shared = attachments.length > 0 ? await queryAllFiles('sharedWith', 'array-contains', userId) : [];

  const candidates = new Map<string, any>();
  for (const file of [...owned, ...shared]) {
    if (file.fileType !== 'attachment' && file.fileType !== 'chat') candidates.set(file.id, file);
  }

  const unreferenced = new Map(attachments.map(file => [file.id, file]));
  let totalForms = 0;
  for (const file of candidates.values()) {
    try {
      const names = await decryptNames(file, userId, privateKey);
      if (file.fileType !== 'form' && !names.some(isFormFile)) continue;
      totalForms++;
      const content = new TextDecoder().decode(
        await FileAccessService.loadFileContent(file, userId, privateKey)
      );
      JSON.parse(content); // garbage must not pass for "no attachments"
      for (const id of unreferenced.keys()) {
        if (content.includes(id)) unreferenced.delete(id);
      }
    } catch (error) {
      console.error(`Attachment scan stopped: could not read file ${file.id}`, error);
      throw new Error('A file could not be read, so attachments cannot be checked safely. Nothing was deleted.');
    }
  }

  return { attachments, orphaned: [...unreferenced.values()], totalForms };
}

/**
 * Find and clean up orphaned form attachments
 * These are attachment files that are no longer referenced by any form
 */
export async function cleanupOrphanedFormAttachments(
  userId: string,
  privateKey: string,
  dryRun: boolean = true
): Promise<{ orphaned: string[]; deleted: string[]; errors: Array<{ id: string; error: string }> }> {
  const { orphaned } = await findOrphanedAttachments(userId, privateKey);
  const result = {
    orphaned: orphaned.map(file => file.id as string),
    deleted: [] as string[],
    errors: [] as Array<{ id: string; error: string }>
  };
  if (dryRun) return result;

  for (const attachment of orphaned) {
    try {
      await deleteFile(attachment);
      result.deleted.push(attachment.id);
    } catch (error) {
      result.errors.push({ id: attachment.id, error: error instanceof Error ? error.message : 'Unknown error' });
    }
  }

  return result;
}

/**
 * Get statistics about form attachments
 */
export async function getFormAttachmentStats(
  userId: string,
  privateKey: string
): Promise<{
  totalAttachments: number;
  referencedAttachments: number;
  orphanedAttachments: number;
  totalForms: number;
}> {
  const { attachments, orphaned, totalForms } = await findOrphanedAttachments(userId, privateKey);
  return {
    totalAttachments: attachments.length,
    referencedAttachments: attachments.length - orphaned.length,
    orphanedAttachments: orphaned.length,
    totalForms
  };
}
