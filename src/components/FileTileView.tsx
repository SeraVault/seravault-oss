import React from 'react';
import {
  Box,
  Card,
  CardActionArea,
  Checkbox,
  IconButton,
  Typography,
  useTheme,
  useMediaQuery,
} from '@mui/material';
import {
  Folder,
  InsertDriveFile,
  Chat,
  Star,
  StarBorder,
} from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import type { FileData } from '../files';
import type { Folder as FolderData } from '../database';
import { isFormFile, getFormDisplayName } from '../utils/formFiles';
import { getIconForFormFile } from '../utils/formIcons';
import { getUserFavoriteStatus } from '../services/userFavoritesManagement';

// Same prop surface as FileTable so MainContent can swap between the two views
// with no prop changes. Grid is an alternative *rendering* of the identical data.
interface FileTileViewProps {
  folders: FolderData[];
  files: FileData[];
  onFolderClick?: (folderId: string) => void;
  onFileClick?: (file: FileData) => void;
  onContextMenu?: (event: React.MouseEvent, item: FileData | FolderData, type: 'file' | 'folder') => void;
  onLongPressStart?: (item: FileData | FolderData, type: 'file' | 'folder') => void;
  onLongPressEnd?: () => void;
  onToggleFavorite?: (fileId: string) => void;
  userId?: string;
  selectedFolders?: Set<string>;
  selectedFiles?: Set<string>;
  onToggleFolderSelection?: (folderId: string) => void;
  onToggleFileSelection?: (fileId: string) => void;
  clipboardItem?: { type: 'file' | 'folder'; item: FileData | FolderData; operation: 'cut' | 'copy' } | null;
  onMoveItem?: (itemId: string, itemType: 'file' | 'folder', targetFolderId: string | null) => void;
}

const FileTileView: React.FC<FileTileViewProps> = React.memo(({
  folders,
  files,
  onFolderClick,
  onFileClick,
  onContextMenu,
  onLongPressStart,
  onLongPressEnd,
  onToggleFavorite,
  userId,
  selectedFolders = new Set(),
  selectedFiles = new Set(),
  onToggleFolderSelection,
  onToggleFileSelection,
  clipboardItem,
  onMoveItem,
}) => {
  const { t } = useTranslation();
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down('sm'));

  // Dimmed/dashed styling for the item currently cut to the clipboard.
  const getClipboardStyles = (id: string | undefined, type: 'file' | 'folder') => {
    if (!clipboardItem || clipboardItem.type !== type || !id) return {};
    if (clipboardItem.item.id !== id) return {};
    return clipboardItem.operation === 'cut'
      ? { opacity: 0.5, outline: `1px dashed ${theme.palette.divider}` }
      : { outline: `1px dashed ${theme.palette.primary.main}` };
  };

  const tileSx = (selected: boolean, extra: object) => ({
    position: 'relative' as const,
    height: '100%',
    borderRadius: 2,
    border: selected
      ? `2px solid ${theme.palette.primary.main}`
      : `1px solid ${theme.palette.divider}`,
    backgroundColor: selected ? 'rgba(25, 118, 210, 0.06)' : undefined,
    transition: 'box-shadow 0.15s, border-color 0.15s',
    '&:hover': { boxShadow: 3 },
    ...extra,
  });

  const tileInnerSx = {
    display: 'flex',
    flexDirection: 'column' as const,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 1,
    p: 2,
    height: '100%',
    minHeight: isMobile ? 96 : 120,
    textAlign: 'center' as const,
  };

  // Responsive grid: more, smaller tiles on wider screens.
  // Fill the flex parent and scroll internally (mirrors FileTable's
  // TableContainer), so long lists get a scrollbar instead of overflowing.
  const gridSx = {
    display: 'grid',
    gap: isMobile ? 1 : 2,
    gridTemplateColumns: isMobile
      ? 'repeat(auto-fill, minmax(96px, 1fr))'
      : 'repeat(auto-fill, minmax(140px, 1fr))',
    // Rows size to content so tiles don't stretch to fill the column height.
    gridAutoRows: 'min-content',
    alignContent: 'start',
    p: isMobile ? 1 : 2,
    // Extra bottom padding so the last row can scroll clear of the floating
    // FAB (64px tall at bottom:32 ≈ ~96px) instead of sitting underneath it.
    pb: '112px',
    flexGrow: 1,
    minHeight: 0,
    overflow: 'auto',
    width: '100%',
    ...(isMobile && { WebkitOverflowScrolling: 'touch' }),
  };

  const iconSize = isMobile ? 40 : 52;

  const renderName = (name: string | { ciphertext: string; nonce: string }) =>
    typeof name === 'string' ? name : t('common.encrypted', '[Encrypted]');

  return (
    <Box sx={gridSx}>
      {/* Folders first */}
      {folders.map((folder) => {
        const selected = folder.id ? selectedFolders.has(folder.id) : false;
        return (
          <Card
            key={`folder-${folder.id}`}
            elevation={0}
            sx={tileSx(selected, getClipboardStyles(folder.id, 'folder'))}
            onContextMenu={onContextMenu ? (e) => onContextMenu(e, folder, 'folder') : undefined}
            onTouchStart={onLongPressStart ? () => onLongPressStart(folder, 'folder') : undefined}
            onTouchEnd={onLongPressEnd}
            onTouchCancel={onLongPressEnd}
            // Drag-and-drop: folders are both draggable and drop targets.
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData(
                'application/json',
                JSON.stringify({ id: folder.id, type: 'folder', name: folder.name })
              );
              e.dataTransfer.effectAllowed = 'move';
            }}
            onDragOver={onMoveItem ? (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; } : undefined}
            onDrop={onMoveItem ? (e) => {
              e.preventDefault();
              try {
                const data = JSON.parse(e.dataTransfer.getData('application/json'));
                if (data?.id && data.id !== folder.id) {
                  onMoveItem(data.id, data.type, folder.id ?? null);
                }
              } catch { /* ignore malformed drag payloads */ }
            } : undefined}
          >
            {onToggleFolderSelection && (
              <Checkbox
                checked={selected}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => { e.stopPropagation(); folder.id && onToggleFolderSelection(folder.id); }}
                size="small"
                sx={{ position: 'absolute', top: 2, left: 2, p: 0.5, zIndex: 1 }}
              />
            )}
            <CardActionArea
              sx={tileInnerSx}
              onClick={() => folder.id && onFolderClick?.(folder.id)}
            >
              <Folder sx={{ fontSize: iconSize, color: 'primary.main' }} />
              <Typography
                variant={isMobile ? 'caption' : 'body2'}
                sx={{
                  width: '100%',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  display: '-webkit-box',
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: 'vertical',
                  wordBreak: 'break-word',
                }}
              >
                {renderName(folder.name)}
              </Typography>
            </CardActionArea>
          </Card>
        );
      })}

      {/* Files (including forms and chats) */}
      {files.map((file) => {
        const fileName = typeof file.name === 'string' ? file.name : '[Encrypted]';
        const isChat = (file as any).fileType === 'chat';
        const isForm = isFormFile(fileName);
        // Forms show the document title (stripped of the .category.form suffix),
        // matching the list view; regular files show their filename.
        const displayName = isForm ? getFormDisplayName(fileName) : fileName;
        // Forms resolve a type-specific glyph from the category encoded in the
        // filename (e.g. `My Visa.Finance.form`), falling back to the generic
        // form icon when the category is missing or unrecognized.
        const Icon = isChat
          ? Chat
          : isForm
            ? getIconForFormFile(fileName)
            : InsertDriveFile;
        const selected = file.id ? selectedFiles.has(file.id) : false;
        const isFav = userId && file.id ? getUserFavoriteStatus(file, userId) : false;

        return (
          <Card
            key={`file-${file.id}`}
            elevation={0}
            sx={tileSx(selected, getClipboardStyles(file.id, 'file'))}
            onContextMenu={onContextMenu ? (e) => onContextMenu(e, file, 'file') : undefined}
            onTouchStart={onLongPressStart ? () => onLongPressStart(file, 'file') : undefined}
            onTouchEnd={onLongPressEnd}
            onTouchCancel={onLongPressEnd}
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData(
                'application/json',
                JSON.stringify({ id: file.id, type: 'file', name: file.name })
              );
              e.dataTransfer.effectAllowed = 'move';
            }}
          >
            {onToggleFileSelection && (
              <Checkbox
                checked={selected}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => { e.stopPropagation(); file.id && onToggleFileSelection(file.id); }}
                size="small"
                sx={{ position: 'absolute', top: 2, left: 2, p: 0.5, zIndex: 1 }}
              />
            )}
            {onToggleFavorite && !isChat && (
              <IconButton
                size="small"
                onClick={(e) => { e.stopPropagation(); file.id && onToggleFavorite(file.id); }}
                sx={{ position: 'absolute', top: 2, right: 2, p: 0.5, zIndex: 1 }}
                aria-label={t('common.favorite', 'Favorite')}
              >
                {isFav
                  ? <Star fontSize="small" sx={{ color: '#f5c518' }} />
                  : <StarBorder fontSize="small" sx={{ color: 'text.disabled' }} />}
              </IconButton>
            )}
            <CardActionArea
              sx={tileInnerSx}
              onClick={() => onFileClick?.(file)}
            >
              <Icon sx={{ fontSize: iconSize, color: 'primary.main' }} />
              <Typography
                variant={isMobile ? 'caption' : 'body2'}
                sx={{
                  width: '100%',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  display: '-webkit-box',
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: 'vertical',
                  wordBreak: 'break-word',
                }}
              >
                {displayName}
              </Typography>
            </CardActionArea>
          </Card>
        );
      })}
    </Box>
  );
});

FileTileView.displayName = 'FileTileView';

export default FileTileView;
