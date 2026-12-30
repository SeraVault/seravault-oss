import { useState, useCallback, useEffect } from 'react';
import { useFileUpload } from './useFileUpload';
import { FileEncryptionService } from '../services/fileEncryption';
import { backendService } from '../backend/BackendService';

export interface ImageAttachmentMetadata {
  fileId: string;
  storagePath: string;
  encryptedKey: string;
  fileName: string;
}

interface UseImageAttachmentsOptions {
  userId: string;
  privateKey: string;
  folderId?: string;
  participants?: string[];
  onImageUploaded?: (metadata: ImageAttachmentMetadata) => void;
}

// Decrypted bytes carry no content type, so detect it from magic numbers.
// The type must be right for the data: URL to render.
function sniffImageMime(bytes: Uint8Array): string {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, 256)).trimStart();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml';
  return 'image/png';
}

export function useImageAttachments(options: UseImageAttachmentsOptions) {
  const { uploadFile, uploading, uploadProgress } = useFileUpload();
  const [imageCache, setImageCache] = useState<Map<string, string>>(new Map());

  // Debug: Log hook initialization
  useEffect(() => {
    console.log('🎨 useImageAttachments hook initialized - v2.0');
  }, []);

  // Upload an image and return attachment:// URL with metadata callback
  const uploadImage = useCallback(async (file: File): Promise<string> => {
    try {
      console.log('📸 Starting image upload:', file.name, file.size, 'bytes');
      
      const encryptionResult = await uploadFile(file, {
        participants: options.participants || [options.userId],
        folderId: options.folderId,
        privateKey: options.privateKey,
      });

      console.log('🔐 Encryption result:', {
        storagePath: encryptionResult.storagePath,
        hasKeys: !!encryptionResult.encryptedKeys,
        keyCount: Object.keys(encryptionResult.encryptedKeys).length,
      });

      // Extract fileId from storage path (files/userId/uuid)
      const pathParts = encryptionResult.storagePath.split('/');
      const fileId = pathParts[pathParts.length - 1]; // Get the UUID part
      
      console.log('📝 Extracted fileId:', fileId, 'from path:', encryptionResult.storagePath);
      
      if (!fileId) {
        throw new Error('Failed to extract fileId from storage path');
      }
      
      // Get the encrypted key for the current user
      const encryptedKey = encryptionResult.encryptedKeys[options.userId];
      
      if (!encryptedKey) {
        console.error('❌ No encrypted key found for userId:', options.userId);
        console.error('Available keys:', Object.keys(encryptionResult.encryptedKeys));
        throw new Error('Encrypted key not found for current user');
      }

      // Store metadata via callback
      const metadata: ImageAttachmentMetadata = {
        fileId,
        storagePath: encryptionResult.storagePath,
        encryptedKey,
        fileName: file.name,
      };

      console.log('✅ Image metadata created:', metadata);

      if (options.onImageUploaded) {
        options.onImageUploaded(metadata);
      }
      
      const attachmentUrl = `attachment://${fileId}`;
      
      console.log('✅ Returning attachment URL:', attachmentUrl);
      
      return attachmentUrl;
    } catch (error) {
      console.error('❌ Failed to upload image:', error);
      throw error;
    }
  }, [uploadFile, options]);

  // Decrypt an image and return a data: URL. A data: URL (not blob:) is
  // required because rendered HTML passes through DOMPurify, whose default
  // URI policy strips blob: sources from <img> but allows data: — and it
  // also keeps working in the detached print window.
  const decryptImage = useCallback(async (
    storagePath: string,
    encryptedKey: string
  ): Promise<string> => {
    try {
      // Check cache first
      if (imageCache.has(storagePath)) {
        return imageCache.get(storagePath)!;
      }

      // Download encrypted file using backend service
      const url = await backendService.storage.getDownloadURL(storagePath);
      const response = await fetch(url);
      const encryptedData = new Uint8Array(await response.arrayBuffer());

      // Decrypt the image
      const decryptedData = await FileEncryptionService.decryptFile(
        encryptedData,
        encryptedKey,
        options.privateKey
      );

      // Encode as a data: URL ('image/*' is not a real MIME type and would
      // not render from a data: URL, so sniff the actual format).
      const blob = new Blob([decryptedData.buffer as ArrayBuffer], {
        type: sniffImageMime(decryptedData),
      });
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });

      // Cache the result
      setImageCache(prev => new Map(prev).set(storagePath, dataUrl));

      return dataUrl;
    } catch (error) {
      console.error('Failed to decrypt image:', error);
      throw error;
    }
  }, [imageCache, options.privateKey]);

  // Process HTML content to replace attachment:// URLs with data: URLs
  const processHtmlContent = useCallback(async (
    html: string,
    attachments: Array<{ fileId: string; storagePath: string; encryptedKey: string }>
  ): Promise<string> => {
    // Find all attachment:// URLs in the HTML
    const attachmentRegex = /attachment:\/\/([a-zA-Z0-9_-]+)/g;
    const matches = [...html.matchAll(attachmentRegex)];

    if (matches.length === 0) return html;

    // Decrypt all referenced attachments in parallel
    const replacements = await Promise.all(
      matches.map(async (match) => {
        const fileId = match[1];
        const attachment = attachments.find(a => a.fileId === fileId);
        if (!attachment) return null;
        try {
          const dataUrl = await decryptImage(attachment.storagePath, attachment.encryptedKey);
          return { placeholder: match[0], dataUrl };
        } catch (error) {
          console.error(`Failed to process attachment ${fileId}:`, error);
          return null; // Keep original attachment:// URL if decryption fails
        }
      })
    );

    let processedHtml = html;
    for (const replacement of replacements) {
      if (replacement) {
        processedHtml = processedHtml.replace(replacement.placeholder, replacement.dataUrl);
      }
    }

    return processedHtml;
  }, [decryptImage]);

  return {
    uploadImage,
    decryptImage,
    processHtmlContent,
    uploading,
    uploadProgress,
  };
}
