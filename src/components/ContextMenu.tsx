import React from 'react';
import { Menu, MenuItem, Divider } from '@mui/material';
import { Edit, ContentCut, ContentCopy, Delete, Share, Archive, Unarchive } from '@mui/icons-material';

export interface ContextMenuProps {
  open: boolean;
  mouseX: number;
  mouseY: number;
  onClose: () => void;
  onRename: () => void;
  onEditForm?: () => void;
  onCut: () => void;
  onCopy: () => void;
  onShare?: () => void;
  onDelete: () => void;
  onArchive?: () => void;
  onRestore?: () => void;
  itemType: 'file' | 'folder';
  hideCopy?: boolean; // Hide copy option (e.g., for chat files)
  isArchiveView?: boolean; // Whether we're currently in the archive view
  // ACL (v1.1.0): hide affordances the current viewer isn't permitted to use.
  // These mirror the database rules (which are the real boundary) so a
  // read-only user doesn't see Rename/Delete/Share buttons that would be denied.
  // All default to true so existing callers keep full menus.
  canRename?: boolean;  // requires write+
  // canDelete controls whether the delete/remove item shows. It should be true
  // for anyone with ACCESS: the owner deletes the item outright, a shared user
  // removes themselves ("remove me" / pseudo-delete). isOwner picks the label.
  canDelete?: boolean;
  isOwner?: boolean;    // true → "Delete"; false (shared) → "Remove me"
  canShareItem?: boolean; // requires full+ (owner or full)
}

const ContextMenu: React.FC<ContextMenuProps> = ({
  open,
  mouseX,
  mouseY,
  onClose,
  onRename,
  onCut,
  onCopy,
  onShare,
  onDelete,
  onArchive,
  onRestore,
  // itemType is still part of the props (callers pass it) but is no longer read
  // here — Share is now offered for both files and folders.
  hideCopy = false,
  isArchiveView = false,
  canRename = true,
  canDelete = true,
  isOwner = true,
  canShareItem = true,
}) => {
  return (
    <Menu
      open={open}
      onClose={onClose}
      anchorReference="anchorPosition"
      anchorPosition={open ? { top: mouseY, left: mouseX } : undefined}
    >
      {canRename && (
        <MenuItem onClick={onRename}>
          <Edit sx={{ mr: 1 }} />
          Rename
        </MenuItem>
      )}
      {canRename && <Divider />}
      <MenuItem onClick={onCut}>
        <ContentCut sx={{ mr: 1 }} />
        Cut
      </MenuItem>
      {!hideCopy && (
        <MenuItem onClick={onCopy}>
          <ContentCopy sx={{ mr: 1 }} />
          Copy
        </MenuItem>
      )}

      {onShare && canShareItem && <Divider />}
      {onShare && canShareItem && (
        <MenuItem onClick={onShare}>
          <Share sx={{ mr: 1 }} />
          Share
        </MenuItem>
      )}

      <Divider />
      {isArchiveView && onRestore && (
        <MenuItem onClick={onRestore}>
          <Unarchive sx={{ mr: 1 }} />
          Restore
        </MenuItem>
      )}
      {!isArchiveView && onArchive && (
        <MenuItem onClick={onArchive}>
          <Archive sx={{ mr: 1 }} />
          Archive
        </MenuItem>
      )}
      {canDelete && <Divider />}
      {canDelete && (
        <MenuItem onClick={onDelete} sx={{ color: 'error.main' }}>
          <Delete sx={{ mr: 1 }} />
          {isOwner ? 'Delete' : 'Remove me'}
        </MenuItem>
      )}
    </Menu>
  );
};

export default ContextMenu;