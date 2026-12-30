import React, { useState, useEffect, useRef, Suspense } from 'react';
import {
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Box,
  Typography,
  TextField,
  IconButton,
  Avatar,
  Divider,
  Menu,
  MenuItem,
  ListItemIcon,
  ListItemText,
  useTheme,
  useMediaQuery,
  Alert,
  Button,
  LinearProgress,
  List,
  ListItemButton,
  ListItemAvatar,
} from '@mui/material';
import { InsertDriveFile as FileIcon } from '@mui/icons-material';
import {
  Close,
  Send as SendIcon,
  Group as GroupIcon,
  Person as PersonIcon,
  MoreVert as MoreVertIcon,
  Share as ShareIcon,
  Print as PrintIcon,
  Download as DownloadIcon,
  AttachFile as AttachFileIcon,
  UploadFile as UploadFileIcon,
  Folder as FolderIcon,
  Edit as EditIcon,
} from '@mui/icons-material';
import DOMPurify from 'dompurify';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../auth/AuthContext';
import { usePassphrase } from '../auth/PassphraseContext';
import { ChatService } from '../services/chatService';
import type { Conversation, ChatMessage } from '../types/chat';
import ChatMessageList from './ChatMessageList';
import FileViewer from './FileViewer';
import { getUserProfile, updateUserProfile } from '../database';
import type { FileData } from '../files';
import { useFileUpload } from '../hooks/useFileUpload';
import { useClipboard } from '../context/ClipboardContext';
import PrintSecurityWarningDialog from './PrintSecurityWarningDialog';
import { useGlobalFileIndex } from '../hooks/useGlobalFileIndex';
import { FileEncryptionService } from '../services/fileEncryption';
import { isFormFile } from '../utils/formFiles';

// Forms are rendered with the same viewer the main app uses, so shared forms in
// chat look like proper forms rather than raw JSON. Statically imported for
// offline availability (previously lazy).
import FormFileViewer from './FormFileViewer';

interface ChatViewerProps {
  open: boolean;
  conversationId: string | null;
  onClose: () => void;
  onShare?: () => void;
}

const ChatViewer: React.FC<ChatViewerProps> = ({
  open,
  conversationId,
  onClose,
  onShare,
}) => {
  const { t } = useTranslation();
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down('md'));
  const { user } = useAuth();
  const { privateKey } = usePassphrase();

  const [conversation, setConversation] = useState<Conversation | null>(null);
  // Decrypted group-chat name (encrypted at rest with the conversation key).
  const [decryptedGroupName, setDecryptedGroupName] = useState<string | null>(null);
  const [renameDialogOpen, setRenameDialogOpen] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [messageInput, setMessageInput] = useState('');
  const [sending, setSending] = useState(false);
  const [participantNames, setParticipantNames] = useState<Record<string, string>>({});
  const [menuAnchor, setMenuAnchor] = useState<null | HTMLElement>(null);
  const [loading, setLoading] = useState(false);
  const [attachedFiles, setAttachedFiles] = useState<File[]>([]);
  const [copySuccess, setCopySuccess] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Attach menu (Upload from device / Attach from vault) + vault picker
  const [attachMenuAnchor, setAttachMenuAnchor] = useState<null | HTMLElement>(null);
  const [vaultPickerOpen, setVaultPickerOpen] = useState(false);
  const [vaultAttachError, setVaultAttachError] = useState<string | null>(null);
  const [vaultSearch, setVaultSearch] = useState('');
  // Vault files staged for sending (like attachedFiles, but references to existing
  // vault files). Sent together with any caption when the user presses Send.
  const [stagedVaultFiles, setStagedVaultFiles] = useState<
    Array<{ rawFile: FileData; displayName: string }>
  >([]);

  // Use the file upload hook for upload progress and quota handling
  const { uploadFile, uploading, uploadProgress } = useFileUpload();
  const { copyItem } = useClipboard();
  // All vault files accessible to the user (decrypted names via entries) — used
  // by the "Attach from vault" picker. Only real files, not chat conversations.
  const { entries: vaultFileEntries } = useGlobalFileIndex();

  // File viewer state
  const [fileViewerOpen, setFileViewerOpen] = useState(false);
  const [selectedFile, setSelectedFile] = useState<FileData | null>(null);
  const [selectedFileContent, setSelectedFileContent] = useState<ArrayBuffer | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  // Message-level feedback when a file attachment can't be opened (e.g. the
  // underlying vault file was deleted, so the shared blob is gone).
  const [fileOpenError, setFileOpenError] = useState<string | null>(null);
  // Form attachments open in the app's FormFileViewer (view-only in chat).
  const [selectedFormFile, setSelectedFormFile] = useState<FileData | null>(null);
  const [formViewerOpen, setFormViewerOpen] = useState(false);
  const [printWarningOpen, setPrintWarningOpen] = useState(false);
  const [currentUserProfile, setCurrentUserProfile] = useState<{ showPrintWarning?: boolean } | null>(null);

  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Load user profile for print warning preference
  useEffect(() => {
    if (!user) return;

    getUserProfile(user.uid)
      .then(profile => {
        if (profile) {
          setCurrentUserProfile(profile);
        }
      })
      .catch(error => {
        console.error('Failed to load user profile:', error);
      });
  }, [user]);

  // Load conversation and participant names
  useEffect(() => {
    if (!conversationId || !user || !privateKey) return;

    setLoading(true);

    ChatService.getConversation(conversationId)
      .then(async (convo) => {
        if (convo) {
          setConversation(convo);

          // Decrypt the group name (encrypted with the conversation key). For
          // individual chats the display name is the other participant's name,
          // computed below, so we only need this for groups.
          if (convo.type === 'group') {
            const name = await ChatService.getDecryptedConversationName(convo, user.uid, privateKey);
            setDecryptedGroupName(name);
          } else {
            setDecryptedGroupName(null);
          }

          // Load participant names
          const names: Record<string, string> = {};
          for (const participantId of convo.participants) {
            if (participantId !== user.uid) {
              try {
                const profile = await getUserProfile(participantId);
                if (profile) {
                  names[participantId] = profile.displayName || profile.email || 'Unknown User';
                }
              } catch (error: unknown) {
                console.error('Error fetching participant profile:', error);
                names[participantId] = 'Unknown User';
              }
            }
          }
          setParticipantNames(names);
        }
      })
      .catch((error) => {
        console.error('Failed to load conversation:', error);
      })
      .finally(() => {
        setLoading(false);
      });
  }, [conversationId, user, privateKey]);

  // Subscribe to messages
  useEffect(() => {
    if (!conversationId || !user || !privateKey) return;

    let refreshInterval: NodeJS.Timeout;

    const setupChat = async () => {
      const unsubscribe = ChatService.subscribeToMessages(
        conversationId,
        user.uid,
        privateKey,
        (msgs) => {
          setMessages(msgs);
        }
      );

      // Mark as read when opening
      await ChatService.markConversationAsRead(conversationId, user.uid);

      // Track active chat session to prevent notifications
      const { ActiveChatSessionService } = await import('../services/activeChatSession');
      await ActiveChatSessionService.setActiveChatSession(user.uid, conversationId);

      // Refresh session every 3 minutes to keep it active
      refreshInterval = setInterval(async () => {
        await ActiveChatSessionService.refreshActiveChatSession();
      }, 3 * 60 * 1000);

      return () => {
        unsubscribe();
        clearInterval(refreshInterval);
        // Clear active session when chat is closed
        ActiveChatSessionService.clearActiveChatSession();
      };
    };

    const cleanup = setupChat();

    return () => {
      cleanup.then(cleanupFn => cleanupFn?.());
    };
  }, [conversationId, user, privateKey]);

  // Auto-scroll to bottom when new messages arrive
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) {
      setAttachedFiles(prev => [...prev, ...Array.from(files)]);
    }
    // Reset input to allow selecting the same file again (important for Firefox)
    if (e.target) {
      e.target.value = '';
    }
  };

  const handleAttachClick = (e: React.MouseEvent<HTMLElement>) => {
    // Open a small menu: upload from device, or attach an existing vault file.
    setAttachMenuAnchor(e.currentTarget);
  };

  const handleCloseAttachMenu = () => setAttachMenuAnchor(null);

  const handlePickDeviceFile = () => {
    handleCloseAttachMenu();
    fileInputRef.current?.click();
  };

  const handleOpenVaultPicker = () => {
    handleCloseAttachMenu();
    setVaultAttachError(null);
    setVaultPickerOpen(true);
  };

  /**
   * Stage an existing vault file for sending. Mirrors picking a local file: it
   * does NOT send immediately — the file is added to the pending attachments and
   * sent (with any caption) when the user presses Send. The actual re-wrap +
   * message send happens in sendVaultReferenceMessage.
   */
  const handleAttachVaultFile = (vaultFile: FileData, displayName: string) => {
    if (!user) return;

    // Chat conversations are also stored in the files collection; never allow
    // attaching one, and require a real storage blob + a key we can unwrap.
    if ((vaultFile as any).fileType === 'chat' || !vaultFile.storagePath) {
      setVaultAttachError(t('chat.vaultAttachNotAFile', 'That item cannot be attached.'));
      return;
    }
    if (!vaultFile.encryptedKeys?.[user.uid]) {
      setVaultAttachError(
        t('chat.vaultAttachNoAccess', "You don't have a key to re-share this file.")
      );
      return;
    }

    const name =
      displayName ||
      (typeof vaultFile.name === 'string' ? vaultFile.name : t('chat.encryptedFile', 'Encrypted file'));

    setStagedVaultFiles((prev) => [...prev, { rawFile: vaultFile, displayName: name }]);
    setVaultAttachError(null);
    setVaultPickerOpen(false);
  };

  /**
   * Send a single staged vault file as a chat message that REFERENCES the vault
   * file's existing storage blob (no re-upload). Wraps the file key for the chat
   * participants onto the message; the vault file's own sharing is untouched, so
   * it never appears in participants' browsers. isVaultReference:true tells the
   * message-delete path to leave the shared blob alone. If the vault file is
   * later deleted the blob vanishes and the attachment is handled gracefully.
   */
  const sendVaultReferenceMessage = async (staged: {
    rawFile: FileData;
    displayName: string;
  }) => {
    if (!conversationId || !user || !privateKey) return;

    const { rawFile, displayName } = staged;
    const ownKey = rawFile.encryptedKeys?.[user.uid];
    if (!ownKey || !rawFile.storagePath) {
      throw new Error('Vault file is no longer attachable');
    }

    const participants = conversation?.participants || [];

    // Re-wrap the file key for every chat participant (including self).
    const { encryptedKeys, failures } = await FileEncryptionService.shareFileWithUsers(
      ownKey,
      privateKey,
      participants
    );

    // The sender must always be able to open their own attachment. If we
    // couldn't wrap for the sender, abort — the message would be unreadable.
    if (!encryptedKeys[user.uid]) {
      throw new Error('Could not wrap file key for sender');
    }
    if (failures.length > 0) {
      // Non-fatal: some participants won't be able to open it, but the file is
      // still shared with everyone we could wrap for.
      console.warn('Some participants could not receive the vault attachment key:', failures);
    }

    const numericSize = parseInt(String(rawFile.size).replace(/[^0-9]/g, ''), 10) || 0;

    const fileMetadata: ChatMessage['fileMetadata'] = {
      fileName: displayName,
      fileSize: numericSize,
      mimeType: (rawFile as any).mimeType || 'application/octet-stream',
      storagePath: rawFile.storagePath,
      encryptedKeys,
      isVaultReference: true,
    };

    await ChatService.sendMessage(
      conversationId,
      user.uid,
      privateKey,
      `Shared a file: ${displayName}`,
      'file',
      fileMetadata
    );
  };

  const handleRemoveStagedVaultFile = (index: number) => {
    setStagedVaultFiles((prev) => prev.filter((_, i) => i !== index));
  };

  // Only the creator (owner) may rename, and only group chats have an editable
  // name (individual chats show the other participant's name).
  const canRenameChat =
    !!conversation &&
    conversation.type === 'group' &&
    conversation.owner === user?.uid;

  const handleOpenRename = () => {
    setMenuAnchor(null);
    setRenameValue(getConversationName());
    setRenameDialogOpen(true);
  };

  const handleConfirmRename = async () => {
    if (!conversationId || !user || !privateKey) return;
    const trimmed = renameValue.trim();
    if (!trimmed) return;

    setRenaming(true);
    try {
      await ChatService.renameConversation(conversationId, user.uid, privateKey, trimmed);
      setDecryptedGroupName(trimmed);
      setConversation((prev) => (prev ? { ...prev, groupName: trimmed } : prev));
      setRenameDialogOpen(false);
    } catch (error) {
      console.error('Failed to rename conversation:', error);
      setFileOpenError(t('chat.renameFailed', 'Failed to rename the chat. Please try again.'));
    } finally {
      setRenaming(false);
    }
  };

  const handleRemoveAttachment = (index: number) => {
    setAttachedFiles(prev => prev.filter((_, i) => i !== index));
  };

  const handleClearAllAttachments = () => {
    setAttachedFiles([]);
    setStagedVaultFiles([]);
  };

  const handleDeleteMessage = async (messageId: string) => {
    if (!conversationId || !user) return;
    
    try {
      await ChatService.deleteMessage(conversationId, messageId, user.uid);
    } catch (error) {
      console.error('Failed to delete message:', error);
      throw error; // Re-throw to be handled by caller
    }
  };

  const handleCopyMessage = async (message: ChatMessage) => {
    if (!message) return;

    try {
      // If it's a file message, copy the file to app clipboard for pasting
      if (message.type === 'file' && message.fileMetadata) {
        // Create a FileData object from the chat attachment
        const fileData: FileData = {
          id: message.id || '',
          name: message.fileMetadata.fileName,
          size: `${message.fileMetadata.fileSize} bytes`,
          storagePath: message.fileMetadata.storagePath,
          owner: message.senderId,
          sharedWith: [],
          encryptedKeys: message.fileMetadata.encryptedKeys || {},
          parent: null,
          createdAt: message.timestamp instanceof Date 
            ? message.timestamp 
            : (message.timestamp as any)?.toDate 
              ? (message.timestamp as any).toDate() 
              : new Date(),
          lastModified: message.timestamp instanceof Date 
            ? message.timestamp 
            : (message.timestamp as any)?.toDate 
              ? (message.timestamp as any).toDate() 
              : new Date(),
        };

        // Copy to app clipboard for pasting into folders
        copyItem('file', fileData);
        setCopySuccess(true);
        setTimeout(() => setCopySuccess(false), 2000);
      } else {
        // For text messages, copy the text to system clipboard
        const content = (message as { content?: string }).content || '[Encrypted]';
        await navigator.clipboard.writeText(content);
        setCopySuccess(true);
        setTimeout(() => setCopySuccess(false), 2000);
      }
    } catch (error) {
      console.error('Failed to copy:', error);
      alert('Failed to copy. Please try again.');
    }
  };

  const handleSendFileMessage = async (file: File) => {
    if (!conversationId || !user || !privateKey) return;


    try {
      // Get conversation participants
      const participants = conversation?.participants || [];

      // Use the upload hook which handles quota checking, progress, and encryption
      const encryptionResult = await uploadFile(file, {
        folderId: null, // No folder for chat attachments
        participants,
        privateKey,
      });

      // Send message with file metadata including encryption keys
      const fileMetadata: ChatMessage['fileMetadata'] = {
        fileName: file.name,
        fileSize: file.size,
        mimeType: file.type,
        storagePath: encryptionResult.storagePath,
        encryptedKeys: encryptionResult.encryptedKeys,
      };

      await ChatService.sendMessage(
        conversationId,
        user.uid,
        privateKey,
        `Shared a file: ${file.name}`,
        'file',
        fileMetadata
      );

      // Don't clear attachments here - handled by handleSendMessage after all files sent
    } catch (error) {
      console.error('Failed to send file:', error);
      {
        alert('Failed to send file. Please try again.');
      }
      throw error; // Re-throw to handle in batch send
    }
  };

  const handleSendMessage = async () => {
    if (!conversationId || !user || !privateKey) return;

    // If there are attachments (local uploads and/or staged vault files), send them.
    if (attachedFiles.length > 0 || stagedVaultFiles.length > 0) {
      setSending(true);
      try {
        // Local uploads first, then vault references. Send sequentially.
        for (const file of attachedFiles) {
          await handleSendFileMessage(file);
        }
        for (const staged of stagedVaultFiles) {
          await sendVaultReferenceMessage(staged);
        }
        // Clear everything only after all sends succeed.
        setAttachedFiles([]);
        setStagedVaultFiles([]);
        setMessageInput('');
      } catch (error) {
        // Local-file errors are surfaced in handleSendFileMessage; surface vault errors here.
        console.error('Failed to send attachments:', error);
        setVaultAttachError(
          t('chat.vaultAttachFailed', 'Failed to attach the file. Please try again.')
        );
      } finally {
        setSending(false);
      }
      return;
    }

    // Otherwise send text message
    if (!messageInput.trim()) return;

    setSending(true);
    try {
      await ChatService.sendMessage(
        conversationId,
        user.uid,
        privateKey,
        messageInput.trim()
      );
      setMessageInput('');
    } catch (error: unknown) {
      console.error('Failed to send message:', error);
    } finally {
      setSending(false);
    }
  };

  const handleKeyPress = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSendMessage();
    }
  };

  const handleFileClick = async (message: ChatMessage) => {
    if (!message.fileMetadata || !user || !privateKey) return;

    setLoadingFile(true);
    setFileOpenError(null);
    try {
      // Check if we have encryption keys
      if (!message.fileMetadata.encryptedKeys || !message.fileMetadata.encryptedKeys[user.uid]) {
        setFileOpenError(
          t('chat.fileNoAccess', 'You do not have access to decrypt this file.')
        );
        return;
      }

      // Build a minimal FileData from the message's fileMetadata. Used both for
      // the form viewer (below) and the regular file viewer.
      const msgTimestamp =
        message.timestamp instanceof Date
          ? message.timestamp
          : (message.timestamp as any)?.toDate
            ? (message.timestamp as any).toDate()
            : new Date();
      const attachmentFileData: FileData = {
        id: message.id || '',
        name: message.fileMetadata.fileName,
        size: `${message.fileMetadata.fileSize} bytes`,
        storagePath: message.fileMetadata.storagePath,
        owner: message.senderId,
        sharedWith: [],
        encryptedKeys: message.fileMetadata.encryptedKeys,
        parent: null,
        createdAt: msgTimestamp,
        lastModified: msgTimestamp,
      };

      // Forms render in the app's FormFileViewer (which self-loads + decrypts
      // from storagePath/encryptedKeys and has its own error/retry handling),
      // so a shared form looks like a form instead of raw JSON.
      if (isFormFile(message.fileMetadata.fileName)) {
        setSelectedFormFile(attachmentFileData);
        setFormViewerOpen(true);
        return;
      }

      // Import necessary services (FileEncryptionService is statically imported)
      const { getFile } = await import('../storage');

      // Download the encrypted file from storage
      const encryptedData = await getFile(message.fileMetadata.storagePath);

      // Decrypt the file using the user's encrypted key
      const decryptedContent = await FileEncryptionService.decryptFile(
        new Uint8Array(encryptedData),
        message.fileMetadata.encryptedKeys[user.uid],
        privateKey
      );

      setSelectedFile(attachmentFileData);
      setSelectedFileContent(decryptedContent.buffer as ArrayBuffer);
      setFileViewerOpen(true);
    } catch (error) {
      console.error('Failed to load file:', error);
      // Distinguish a permanently-gone blob (the underlying vault file was
      // deleted) from a transient/network error. A missing object will never
      // succeed on retry, so tell the user it's gone instead of "try again".
      const code =
        (error as { code?: string })?.code ||
        (error instanceof Error ? error.message : String(error));
      const isMissing =
        typeof code === 'string' &&
        (code.includes('storage/object-not-found') ||
          code.includes('object-not-found') ||
          code.includes('404'));

      if (isMissing) {
        setFileOpenError(
          message.fileMetadata?.isVaultReference
            ? t(
                'chat.fileNoLongerAvailableVault',
                'This file is no longer available — the original vault file was deleted.'
              )
            : t('chat.fileNoLongerAvailable', 'This file is no longer available.')
        );
      } else {
        setFileOpenError(
          t('chat.fileLoadFailed', 'Failed to load file. Please try again.')
        );
      }
    } finally {
      setLoadingFile(false);
    }
  };

  const getConversationName = (): string => {
    if (!conversation) return 'Loading...';

    if (conversation.type === 'group') {
      // Prefer the encrypted (now decrypted) name; fall back to the legacy
      // plaintext groupName for chats created before name encryption.
      return decryptedGroupName || conversation.groupName || t('chat.groupChat', 'Group Chat');
    }

    // For individual chats, show the other participant's name
    const otherParticipantId = conversation.participants.find((id) => id !== user?.uid);
    if (!otherParticipantId) return 'Unknown';

    return participantNames[otherParticipantId] || 'Loading...';
  };

  const handleDownload = () => {
    if (!conversation || messages.length === 0) return;

    // Create a formatted text representation of the chat
    const chatName = getConversationName();
    let chatText = `${chatName}\n`;
    chatText += `${'='.repeat(chatName.length)}\n\n`;

    messages.forEach((msg) => {
      const senderName = msg.senderId === user?.uid 
        ? 'You' 
        : participantNames[msg.senderId] || msg.senderName || 'Unknown User';
      
      let timestamp = '';
      if (msg.timestamp instanceof Date) {
        timestamp = msg.timestamp.toLocaleString();
      } else if (msg.timestamp && typeof msg.timestamp === 'object' && 'toDate' in msg.timestamp) {
        timestamp = (msg.timestamp as any).toDate().toLocaleString();
      }
      
      const content = (msg as any).content || '[Encrypted]';
      chatText += `[${timestamp}] ${senderName}:\n${content}\n\n`;
    });

    // Create and download the file
    const blob = new Blob([chatText], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${chatName.replace(/[^a-z0-9]/gi, '_')}_chat_${new Date().toISOString().split('T')[0]}.txt`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    
    setMenuAnchor(null);
  };

  const handlePrint = () => {
    if (!conversation || messages.length === 0) return;

    // Check if user wants to see warning (default: true)
    const shouldShowWarning = currentUserProfile?.showPrintWarning !== false;

    if (shouldShowWarning) {
      setPrintWarningOpen(true);
      setMenuAnchor(null);
    } else {
      performPrint();
      setMenuAnchor(null);
    }
  };

  const performPrint = () => {
    if (!conversation || messages.length === 0) return;

    // HTML-escape any user-controlled string before it goes into the printed
    // document. The print window is opened with window.open('', '_blank'), which
    // is same-origin, so unescaped values (group name, sender display name) would
    // otherwise allow stored XSS that runs in the app's own origin.
    const escHtml = (s: string) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    // Create a formatted HTML representation of the chat
    const chatName = escHtml(getConversationName());
    let chatHtml = `
      <!DOCTYPE html>
      <html>
      <head>
        <title>${chatName}</title>
        <style>
          body { font-family: Arial, sans-serif; max-width: 800px; margin: 20px auto; padding: 20px; }
          h1 { border-bottom: 2px solid #333; padding-bottom: 10px; }
          .message { margin: 15px 0; padding: 10px; border-left: 3px solid #1976d2; }
          .message-header { font-weight: bold; color: #1976d2; margin-bottom: 5px; }
          .message-time { font-size: 0.85em; color: #666; }
          .message-content { margin-top: 5px; white-space: pre-wrap; }
        </style>
      </head>
      <body>
        <h1>${chatName}</h1>
    `;

    messages.forEach((msg) => {
      const senderName = escHtml(msg.senderId === user?.uid
        ? 'You'
        : participantNames[msg.senderId] || msg.senderName || 'Unknown User');

      let timestamp = '';
      if (msg.timestamp instanceof Date) {
        timestamp = msg.timestamp.toLocaleString();
      } else if (msg.timestamp && typeof msg.timestamp === 'object' && 'toDate' in msg.timestamp) {
        timestamp = (msg.timestamp as any).toDate().toLocaleString();
      }

      const content = (msg as any).content || '[Encrypted]';
      const escapedContent = escHtml(content);

      chatHtml += `
        <div class="message">
          <div class="message-header">${senderName}</div>
          <div class="message-time">${escHtml(timestamp)}</div>
          <div class="message-content">${escapedContent}</div>
        </div>
      `;
    });

    chatHtml += `
      </body>
      </html>
    `;

    // Open print window. Sanitize the whole document as defense in depth even
    // though every interpolated value is already HTML-escaped above.
    const printWindow = window.open('', '_blank');
    if (printWindow) {
      printWindow.document.write(
        DOMPurify.sanitize(chatHtml, { WHOLE_DOCUMENT: true })
      );
      printWindow.document.close();
      printWindow.onload = () => {
        printWindow.print();
      };
    }
  };

  const handleNeverShowPrintWarning = async () => {
    if (user?.uid) {
      try {
        await updateUserProfile(user.uid, { showPrintWarning: false });
        setCurrentUserProfile({ ...currentUserProfile, showPrintWarning: false });
      } catch (error) {
        console.error('Failed to update print warning preference:', error);
      }
    }
  };

  if (!user || !privateKey) {
    return null;
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      maxWidth="md"
      fullWidth
      fullScreen={isMobile}
      PaperProps={{
        sx: {
          height: isMobile ? '100%' : '80vh',
          maxHeight: isMobile ? '100%' : '80vh',
          display: 'flex',
          flexDirection: 'column',
        },
      }}
    >
      {/* Header */}
      <DialogTitle
        sx={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          borderBottom: 1,
          borderColor: 'divider',
          py: 2,
          px: 3,
        }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, flex: 1, minWidth: 0 }}>
          <Avatar>
            {conversation?.type === 'group' ? <GroupIcon /> : <PersonIcon />}
          </Avatar>
          <Box sx={{ minWidth: 0, flex: 1 }}>
            <Typography variant="h6" noWrap>
              {getConversationName()}
            </Typography>
            {conversation?.type === 'group' && (
              <Typography variant="caption" color="text.secondary">
                {conversation.participants.length} members
              </Typography>
            )}
          </Box>
        </Box>

        <Box sx={{ display: 'flex', gap: 1 }}>
          {onShare && (
            <IconButton onClick={onShare} size="small">
              <ShareIcon />
            </IconButton>
          )}
          <IconButton onClick={(e) => setMenuAnchor(e.currentTarget)} size="small">
            <MoreVertIcon />
          </IconButton>
          <IconButton onClick={onClose} size="small">
            <Close />
          </IconButton>
        </Box>

        <Menu
          anchorEl={menuAnchor}
          open={Boolean(menuAnchor)}
          onClose={() => setMenuAnchor(null)}
        >
          {canRenameChat && (
            <MenuItem onClick={handleOpenRename}>
              <ListItemIcon>
                <EditIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText>{t('chat.renameChat', 'Rename chat')}</ListItemText>
            </MenuItem>
          )}
          <MenuItem onClick={handleDownload}>
            <ListItemIcon>
              <DownloadIcon fontSize="small" />
            </ListItemIcon>
            <ListItemText>Download Chat</ListItemText>
          </MenuItem>
          <MenuItem onClick={handlePrint}>
            <ListItemIcon>
              <PrintIcon fontSize="small" />
            </ListItemIcon>
            <ListItemText>Print Chat</ListItemText>
          </MenuItem>
        </Menu>
      </DialogTitle>

      {/* Messages Area */}
      <DialogContent
        sx={{
          flex: 1,
          overflow: 'auto',
          p: 0,
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        {loading ? (
          <Box
            sx={{
              display: 'flex',
              justifyContent: 'center',
              alignItems: 'center',
              flex: 1,
            }}
          >
            <Typography color="text.secondary">Loading conversation...</Typography>
          </Box>
        ) : conversation ? (
          <Box sx={{ flex: 1, overflow: 'auto', px: 2, py: 2 }}>
            <ChatMessageList
              messages={messages}
              currentUserId={user.uid}
              participantNames={participantNames}
              conversationId={conversationId || undefined}
              onFileClick={handleFileClick}
              onMessageDelete={handleDeleteMessage}
            />
            {copySuccess && (
              <Box
                sx={{
                  position: 'fixed',
                  bottom: 100,
                  left: '50%',
                  transform: 'translateX(-50%)',
                  bgcolor: 'success.main',
                  color: 'white',
                  px: 3,
                  py: 1,
                  borderRadius: 2,
                  zIndex: 9999,
                  boxShadow: 3,
                }}
              >
                <Typography>Copied to clipboard!</Typography>
              </Box>
            )}
            <div ref={messagesEndRef} />
          </Box>
        ) : (
          <Box
            sx={{
              display: 'flex',
              justifyContent: 'center',
              alignItems: 'center',
              flex: 1,
            }}
          >
            <Typography color="text.secondary">Conversation not found</Typography>
          </Box>
        )}
      </DialogContent>

      <Divider />

      {/* Message Input */}
      <DialogActions
        sx={{
          p: 2,
          flexDirection: 'column',
          alignItems: 'stretch',
          gap: 1,
        }}
      >
        {/* File previews (local uploads + staged vault files) */}
        {(attachedFiles.length > 0 || stagedVaultFiles.length > 0) && (
          <Box
            sx={{
              p: 2,
              bgcolor: 'action.hover',
              borderRadius: 2,
              display: 'flex',
              flexDirection: 'column',
              gap: 1,
            }}
          >
            {/* Header with count and clear all button */}
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 0.5 }}>
              <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 'medium' }}>
                {(() => {
                  const count = attachedFiles.length + stagedVaultFiles.length;
                  return `${count} file${count > 1 ? 's' : ''} attached`;
                })()}
              </Typography>
              <Button
                size="small"
                onClick={handleClearAllAttachments}
                disabled={uploading || sending}
                sx={{ minWidth: 'auto', p: 0.5 }}
              >
                {t('chat.clearAll', 'Clear all')}
              </Button>
            </Box>

            {/* Local uploads */}
            {attachedFiles.map((file, index) => (
              <Box
                key={`local-${file.name}-${index}`}
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  p: 1,
                  bgcolor: 'background.paper',
                  borderRadius: 1,
                }}
              >
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, flex: 1 }}>
                  <AttachFileIcon fontSize="small" />
                  <Typography variant="body2" noWrap sx={{ flex: 1, minWidth: 0 }}>
                    {file.name}
                  </Typography>
                  <Typography variant="caption" color="text.secondary" sx={{ flexShrink: 0 }}>
                    ({(file.size / 1024).toFixed(1)} KB)
                  </Typography>
                </Box>
                <IconButton
                  size="small"
                  onClick={() => handleRemoveAttachment(index)}
                  disabled={uploading || sending}
                  sx={{ ml: 1 }}
                >
                  <Close fontSize="small" />
                </IconButton>
              </Box>
            ))}

            {/* Staged vault-file references */}
            {stagedVaultFiles.map((staged, index) => (
              <Box
                key={`vault-${staged.rawFile.id || index}`}
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  p: 1,
                  bgcolor: 'background.paper',
                  borderRadius: 1,
                }}
              >
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, flex: 1 }}>
                  <FolderIcon fontSize="small" color="action" />
                  <Typography variant="body2" noWrap sx={{ flex: 1, minWidth: 0 }}>
                    {staged.displayName}
                  </Typography>
                  <Typography variant="caption" color="text.secondary" sx={{ flexShrink: 0 }}>
                    {t('chat.fromVault', 'from vault')}
                  </Typography>
                </Box>
                <IconButton
                  size="small"
                  onClick={() => handleRemoveStagedVaultFile(index)}
                  disabled={sending}
                  sx={{ ml: 1 }}
                >
                  <Close fontSize="small" />
                </IconButton>
              </Box>
            ))}
          </Box>
        )}

        {/* Upload progress */}
        {uploading && uploadProgress.stage && (
          <Box sx={{ width: '100%', p: 2, bgcolor: 'action.hover', borderRadius: 2 }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', mb: 0.5 }}>
              <Typography variant="caption" color="text.secondary">
                {uploadProgress.fileName && `Uploading: ${uploadProgress.fileName}`}
              </Typography>
              <Typography variant="caption" color="text.secondary">
                {uploadProgress.fileSize}
              </Typography>
            </Box>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', mb: 0.5 }}>
              <Typography variant="caption" color="text.secondary">
                {uploadProgress.stage}
              </Typography>
              <Typography variant="caption" color="text.secondary">
                {Math.round(uploadProgress.progress)}%
              </Typography>
            </Box>
            <LinearProgress 
              variant="determinate" 
              value={uploadProgress.progress}
              sx={{ borderRadius: 1 }}
            />
          </Box>
        )}

        {/* Input row */}
        <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
          <input
            ref={fileInputRef}
            type="file"
            onChange={handleFileSelect}
            style={{ display: 'none' }}
            multiple
            // Force Android's full document picker rather than camera-only.
            accept="*/*"
          />
          <IconButton
            color="primary"
            onClick={handleAttachClick}
            disabled={sending || uploading || !conversation}
            sx={{ flexShrink: 0 }}
          >
            <AttachFileIcon />
          </IconButton>
          <Menu
            anchorEl={attachMenuAnchor}
            open={Boolean(attachMenuAnchor)}
            onClose={handleCloseAttachMenu}
            anchorOrigin={{ vertical: 'top', horizontal: 'left' }}
            transformOrigin={{ vertical: 'bottom', horizontal: 'left' }}
          >
            <MenuItem onClick={handlePickDeviceFile}>
              <ListItemIcon>
                <UploadFileIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText>{t('chat.attachUpload', 'Upload from device')}</ListItemText>
            </MenuItem>
            <MenuItem onClick={handleOpenVaultPicker}>
              <ListItemIcon>
                <FolderIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText>{t('chat.attachFromVault', 'Attach from vault')}</ListItemText>
            </MenuItem>
          </Menu>
          <TextField
            fullWidth
            multiline
            maxRows={4}
            placeholder={
              attachedFiles.length > 0 || stagedVaultFiles.length > 0
                ? t('chat.addCaption', 'Add a caption (optional)...')
                : t('chat.typeMessage', 'Type a message...')
            }
            value={messageInput}
            onChange={(e) => setMessageInput(e.target.value)}
            onKeyPress={handleKeyPress}
            disabled={sending || uploading || !conversation}
            sx={{
              '& .MuiOutlinedInput-root': {
                borderRadius: 3,
              },
            }}
          />
          <IconButton
            color="primary"
            onClick={handleSendMessage}
            disabled={
              (!messageInput.trim() && attachedFiles.length === 0 && stagedVaultFiles.length === 0) ||
              sending ||
              uploading ||
              !conversation
            }
            sx={{
              flexShrink: 0,
              bgcolor: 'primary.main',
              color: 'white',
              '&:hover': {
                bgcolor: 'primary.dark',
              },
              '&.Mui-disabled': {
                bgcolor: 'action.disabledBackground',
              },
            }}
          >
            <SendIcon />
          </IconButton>
        </Box>
      </DialogActions>


      {/* File open error (e.g. attachment's underlying vault file was deleted) */}
      {fileOpenError && (
        <Alert
          severity="warning"
          onClose={() => setFileOpenError(null)}
          sx={{ m: 2, mt: 0 }}
        >
          {fileOpenError}
        </Alert>
      )}

      {/* File Viewer for attachments */}
      <FileViewer
        open={fileViewerOpen}
        file={selectedFile}
        fileContent={selectedFileContent}
        loading={loadingFile}
        onClose={() => {
          setFileViewerOpen(false);
          setSelectedFile(null);
          setSelectedFileContent(null);
        }}
        onDownload={() => {
          if (!selectedFile || !selectedFileContent) return;
          const blob = new Blob([selectedFileContent]);
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = typeof selectedFile.name === 'string' ? selectedFile.name : 'file';
          document.body.appendChild(link);
          link.click();
          document.body.removeChild(link);
          URL.revokeObjectURL(url);
        }}
        userId={user.uid}
      />

      {/* Form Viewer for form attachments (view-only in chat) */}
      {selectedFormFile && formViewerOpen && (
        <Suspense fallback={null}>
          <FormFileViewer
            file={selectedFormFile}
            userId={user.uid}
            privateKey={privateKey || ''}
            onClose={() => {
              setFormViewerOpen(false);
              setSelectedFormFile(null);
            }}
            // Editing a shared form from chat is intentionally not supported — the
            // form lives in the sender's vault. Close the viewer and hint at that.
            onEdit={() => {
              setFormViewerOpen(false);
              setSelectedFormFile(null);
              setFileOpenError(
                t(
                  'chat.formEditInVault',
                  'To edit this form, open it from your vault. Forms shared in chat are view-only.'
                )
              );
            }}
          />
        </Suspense>
      )}

      {/* Print Security Warning Dialog */}
      <PrintSecurityWarningDialog
        open={printWarningOpen}
        onClose={() => setPrintWarningOpen(false)}
        onConfirm={() => {
          setPrintWarningOpen(false);
          performPrint();
        }}
        onNeverShowAgain={() => {
          setPrintWarningOpen(false);
          handleNeverShowPrintWarning();
          performPrint();
        }}
        fileName={getConversationName()}
        isForm={false}
      />

      {/* Attach-from-vault picker */}
      <Dialog
        open={vaultPickerOpen}
        onClose={() => setVaultPickerOpen(false)}
        fullWidth
        maxWidth="sm"
      >
        <DialogTitle>{t('chat.attachFromVaultTitle', 'Attach a file from your vault')}</DialogTitle>
        <DialogContent dividers>
          {vaultAttachError && (
            <Alert severity="error" onClose={() => setVaultAttachError(null)} sx={{ mb: 2 }}>
              {vaultAttachError}
            </Alert>
          )}
          <TextField
            fullWidth
            size="small"
            autoFocus
            placeholder={t('chat.searchVaultFiles', 'Search your files...')}
            value={vaultSearch}
            onChange={(e) => setVaultSearch(e.target.value)}
            sx={{ mb: 2 }}
          />
          {(() => {
            const q = vaultSearch.trim().toLowerCase();
            const attachable = vaultFileEntries.filter((entry) => {
              const rf = entry.rawFile as any;
              // Only real files with a storage blob — never chat conversations.
              if (rf.fileType === 'chat' || !rf.storagePath) return false;
              return !q || entry.searchableName.toLowerCase().includes(q);
            });

            if (attachable.length === 0) {
              return (
                <Typography variant="body2" color="text.secondary" sx={{ py: 3, textAlign: 'center' }}>
                  {q
                    ? t('chat.noVaultFilesMatch', 'No files match your search.')
                    : t('chat.noVaultFiles', 'You have no files to attach yet.')}
                </Typography>
              );
            }

            return (
              <List dense sx={{ maxHeight: 360, overflowY: 'auto' }}>
                {attachable.map((entry) => (
                  <ListItemButton
                    key={entry.fileId}
                    onClick={() =>
                      handleAttachVaultFile(
                        entry.rawFile,
                        // indexedFile.name is the original-case decrypted name;
                        // searchableName is lowercased (for matching only).
                        (typeof entry.indexedFile?.name === 'string' ? entry.indexedFile.name : '') ||
                          entry.searchableName ||
                          ''
                      )
                    }
                  >
                    <ListItemAvatar>
                      <Avatar sx={{ bgcolor: 'action.hover' }}>
                        <FileIcon fontSize="small" color="action" />
                      </Avatar>
                    </ListItemAvatar>
                    <ListItemText
                      primary={
                        (typeof entry.indexedFile?.name === 'string' ? entry.indexedFile.name : '') ||
                        entry.searchableName ||
                        t('chat.encryptedFile', 'Encrypted file')
                      }
                      primaryTypographyProps={{ noWrap: true }}
                    />
                  </ListItemButton>
                ))}
              </List>
            );
          })()}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setVaultPickerOpen(false)}>
            {t('common.cancel', 'Cancel')}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Rename chat dialog (creator-only, group chats) */}
      <Dialog
        open={renameDialogOpen}
        onClose={() => !renaming && setRenameDialogOpen(false)}
        fullWidth
        maxWidth="xs"
      >
        <DialogTitle>{t('chat.renameChat', 'Rename chat')}</DialogTitle>
        <DialogContent>
          <TextField
            fullWidth
            autoFocus
            margin="dense"
            label={t('chat.chatName', 'Chat name')}
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyPress={(e) => {
              if (e.key === 'Enter' && renameValue.trim() && !renaming) {
                e.preventDefault();
                handleConfirmRename();
              }
            }}
            disabled={renaming}
            inputProps={{ maxLength: 100 }}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRenameDialogOpen(false)} disabled={renaming}>
            {t('common.cancel', 'Cancel')}
          </Button>
          <Button
            variant="contained"
            onClick={handleConfirmRename}
            disabled={renaming || !renameValue.trim()}
          >
            {t('common.save', 'Save')}
          </Button>
        </DialogActions>
      </Dialog>
    </Dialog>
  );
};

export default ChatViewer;
