import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import {
  Box,
  Container,
  Paper,
  Link,
  TextField,
  InputAdornment,
  List,
  ListItemButton,
  ListItemText,
  Typography,
  Collapse,
  IconButton,
  Drawer,
  useTheme,
  useMediaQuery,
} from '@mui/material';
import {
  Search as SearchIcon,
  Clear as ClearIcon,
  MenuBook,
  ExpandLess,
  ExpandMore,
  Menu as MenuIcon,
} from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { Components } from 'react-markdown';

/** A parsed H2 section with its H3 subsections and body markdown. */
interface HelpSection {
  id: string;
  title: string;
  body: string; // markdown for this section (H2 heading stripped)
  subsections: { id: string; title: string }[];
  searchText: string; // lowercased title + body for filtering
}

const slug = (text: string) =>
  text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/**
 * Split the help markdown into sections at each H2. Everything before the first
 * H2 (the document title + the old hand-written table of contents) is dropped —
 * the sidebar replaces it.
 */
function parseSections(markdown: string): HelpSection[] {
  const lines = markdown.split('\n');
  const sections: HelpSection[] = [];
  let current: HelpSection | null = null;
  const bodyLines: string[] = [];

  const flush = () => {
    if (current) {
      current.body = bodyLines.join('\n').trim();
      current.searchText = (current.title + ' ' + current.body).toLowerCase();
      sections.push(current);
    }
    bodyLines.length = 0;
  };

  for (const line of lines) {
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    if (h2 && !line.startsWith('###')) {
      flush();
      const title = h2[1].trim();
      current = { id: slug(title), title, body: '', subsections: [], searchText: '' };
      continue;
    }
    if (!current) continue; // skip preamble (title + old TOC)
    const h3 = /^###\s+(.+?)\s*$/.exec(line);
    if (h3) {
      const title = h3[1].trim();
      current.subsections.push({ id: slug(title), title });
    }
    bodyLines.push(line);
  }
  flush();
  return sections;
}

const HelpPage: React.FC = () => {
  const { i18n } = useTranslation();
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down('md'));

  const [rawContent, setRawContent] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [activeId, setActiveId] = useState<string>('');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [navOpen, setNavOpen] = useState(false); // mobile drawer

  const contentRef = useRef<HTMLDivElement>(null);
  const sectionRefs = useRef<Record<string, HTMLElement | null>>({});

  // ── Load markdown (language-specific, English fallback, inline default) ──
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      const language = i18n.language || 'en';
      let content: string | null = null;
      try {
        const r = await fetch(`/content/help.${language}.md`);
        if (r.ok) content = await r.text();
      } catch { /* try fallback */ }
      if (!content) {
        try {
          const r = await fetch('/content/help.en.md');
          if (r.ok) content = await r.text();
        } catch { /* use inline */ }
      }
      if (!cancelled) {
        setRawContent(content || getDefaultHelpContent());
        setLoading(false);
      }
    };
    load();
    return () => { cancelled = true; };
  }, [i18n.language]);

  const sections = useMemo(() => parseSections(rawContent), [rawContent]);

  // Filter sections by the search query (matches title or body).
  const q = query.trim().toLowerCase();
  const visibleSections = useMemo(
    () => (q ? sections.filter((s) => s.searchText.includes(q)) : sections),
    [sections, q],
  );

  // Default the active section to the first once loaded.
  useEffect(() => {
    if (sections.length && !activeId) setActiveId(sections[0].id);
  }, [sections, activeId]);

  // ── Scrollspy: highlight the section currently in view ──
  useEffect(() => {
    if (!visibleSections.length) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]) setActiveId((visible[0].target as HTMLElement).id);
      },
      { rootMargin: '0px 0px -70% 0px', threshold: 0 },
    );
    visibleSections.forEach((s) => {
      const el = sectionRefs.current[s.id];
      if (el) observer.observe(el);
    });
    return () => observer.disconnect();
  }, [visibleSections]);

  const scrollToSection = useCallback((id: string) => {
    const el = sectionRefs.current[id] || document.getElementById(id);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setActiveId(id);
    }
    setNavOpen(false);
  }, []);

  const toggleExpanded = (id: string) =>
    setExpanded((prev) => ({ ...prev, [id]: !prev[id] }));

  // ── Markdown renderer with styled links/anchors ──
  const mdComponents: Components = useMemo(() => ({
    a: ({ href, children }) => {
      if (href?.startsWith('#')) {
        return (
          <Link
            href={href}
            onClick={(e) => { e.preventDefault(); scrollToSection(href.substring(1)); }}
            sx={{ color: 'primary.main', textDecoration: 'none', '&:hover': { textDecoration: 'underline' } }}
          >
            {children}
          </Link>
        );
      }
      return (
        <Link href={href} target="_blank" rel="noopener noreferrer"
          sx={{ color: 'primary.main', '&:hover': { textDecoration: 'underline' } }}>
          {children}
        </Link>
      );
    },
    h3: ({ children }) => {
      const text = children?.toString() || '';
      return <h3 id={slug(text)}>{children}</h3>;
    },
    // Blockquotes become "callout" cards.
    blockquote: ({ children }) => <div className="help-callout">{children}</div>,
  }), [scrollToSection]);

  // ── The section nav (used in both the desktop sidebar and mobile drawer) ──
  const nav = (
    <Box sx={{ width: { xs: 280, md: 244 }, flexShrink: 0 }}>
      <TextField
        fullWidth
        size="small"
        placeholder="Search help…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        sx={{ mb: 1.5 }}
        InputProps={{
          startAdornment: (
            <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment>
          ),
          endAdornment: query ? (
            <InputAdornment position="end">
              <IconButton size="small" onClick={() => setQuery('')} aria-label="Clear search">
                <ClearIcon fontSize="small" />
              </IconButton>
            </InputAdornment>
          ) : undefined,
        }}
      />
      {visibleSections.length === 0 ? (
        <Typography variant="body2" color="text.secondary" sx={{ px: 1, py: 2 }}>
          No help topics match “{query}”.
        </Typography>
      ) : (
        <List dense disablePadding>
          {visibleSections.map((s) => {
            const isActive = activeId === s.id;
            const isOpen = expanded[s.id] ?? isActive;
            return (
              <React.Fragment key={s.id}>
                <ListItemButton
                  selected={isActive}
                  onClick={() => scrollToSection(s.id)}
                  sx={{ borderRadius: 1, mb: 0.25 }}
                >
                  <ListItemText
                    primary={s.title}
                    primaryTypographyProps={{ fontSize: 14, fontWeight: isActive ? 600 : 500 }}
                  />
                  {s.subsections.length > 0 && (
                    <IconButton
                      size="small"
                      edge="end"
                      onClick={(e) => { e.stopPropagation(); toggleExpanded(s.id); }}
                      aria-label={isOpen ? 'Collapse' : 'Expand'}
                    >
                      {isOpen ? <ExpandLess fontSize="small" /> : <ExpandMore fontSize="small" />}
                    </IconButton>
                  )}
                </ListItemButton>
                {s.subsections.length > 0 && (
                  <Collapse in={isOpen} timeout="auto" unmountOnExit>
                    <List dense disablePadding sx={{ pl: 1.5 }}>
                      {s.subsections.map((sub) => (
                        <ListItemButton
                          key={sub.id}
                          onClick={() => scrollToSection(sub.id)}
                          sx={{ borderRadius: 1, py: 0.25 }}
                        >
                          <ListItemText
                            primary={sub.title}
                            primaryTypographyProps={{ fontSize: 13, color: 'text.secondary' }}
                          />
                        </ListItemButton>
                      ))}
                    </List>
                  </Collapse>
                )}
              </React.Fragment>
            );
          })}
        </List>
      )}
    </Box>
  );

  // Styles for rendered markdown (shared by every section).
  const mdSx = {
    '& h3': { fontSize: { xs: '1.05rem', sm: '1.2rem' }, fontWeight: 600, mt: 3, mb: 1, color: 'text.primary', scrollMarginTop: '80px' },
    '& p': { mb: 1.5, lineHeight: 1.7, color: 'text.primary' },
    '& ul, & ol': { mb: 2, pl: 3 },
    '& li': { mb: 0.5, lineHeight: 1.6 },
    '& code': { backgroundColor: 'action.hover', px: 0.75, py: 0.25, borderRadius: 1, fontSize: '0.9em', fontFamily: 'monospace' },
    '& strong': { fontWeight: 600, color: 'text.primary' },
    '& a': { color: 'primary.main', cursor: 'pointer' },
    '& table': { borderCollapse: 'collapse', width: '100%', my: 2, display: 'block', overflowX: 'auto' },
    '& th, & td': { border: 1, borderColor: 'divider', px: 1.5, py: 1, textAlign: 'left', fontSize: '0.9rem' },
    '& th': { backgroundColor: 'action.hover', fontWeight: 600 },
    '& .help-callout': {
      display: 'flex', gap: 1, my: 2, px: 2, py: 1.5, borderRadius: 2,
      backgroundColor: 'action.hover', borderLeft: 4, borderColor: 'primary.main',
      '& p': { m: 0 },
    },
    '& hr': { display: 'none' }, // section dividers are handled by the layout
  } as const;

  return (
    <Container maxWidth="lg" sx={{ py: { xs: 2, md: 4 } }}>
      {/* Mobile: a bar to open the topic drawer */}
      {isMobile && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 2 }}>
          <IconButton onClick={() => setNavOpen(true)} aria-label="Open help topics">
            <MenuIcon />
          </IconButton>
          <MenuBook color="primary" />
          <Typography variant="h6" sx={{ fontWeight: 600 }}>Help</Typography>
        </Box>
      )}

      {loading ? (
        <Box sx={{ textAlign: 'center', py: 6, color: 'text.secondary' }}>Loading help…</Box>
      ) : (
        <Box sx={{ display: 'flex', gap: 3, alignItems: 'flex-start' }}>
          {/* Desktop sticky sidebar */}
          {!isMobile && (
            <Box sx={{ position: 'sticky', top: 24, alignSelf: 'flex-start', maxHeight: 'calc(100vh - 48px)', overflowY: 'auto', px: 1 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1.5 }}>
                <MenuBook color="primary" fontSize="small" />
                <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>Help Topics</Typography>
              </Box>
              {nav}
            </Box>
          )}

          {/* Mobile drawer */}
          <Drawer anchor="left" open={navOpen} onClose={() => setNavOpen(false)}>
            <Box sx={{ p: 2 }}>
              <Typography variant="subtitle1" sx={{ fontWeight: 700, mb: 1.5 }}>Help Topics</Typography>
              {nav}
            </Box>
          </Drawer>

          {/* Content pane */}
          <Paper ref={contentRef} sx={{ p: { xs: 2, md: 4 }, flexGrow: 1, minWidth: 0 }}>
            {visibleSections.length === 0 ? (
              <Typography color="text.secondary">
                No help topics match “{query}”. Try a different word.
              </Typography>
            ) : (
              visibleSections.map((s, i) => (
                <Box
                  key={s.id}
                  id={s.id}
                  ref={(el: HTMLElement | null) => { sectionRefs.current[s.id] = el; }}
                  sx={{ scrollMarginTop: '24px', pt: i === 0 ? 0 : 4, mt: i === 0 ? 0 : 2, borderTop: i === 0 ? 0 : 1, borderColor: 'divider' }}
                >
                  <Typography
                    variant="h5"
                    sx={{ fontWeight: 700, mb: 2, color: 'primary.main', fontSize: { xs: '1.4rem', sm: '1.75rem' } }}
                  >
                    {s.title}
                  </Typography>
                  <Box sx={mdSx}>
                    <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>
                      {s.body}
                    </ReactMarkdown>
                  </Box>
                </Box>
              ))
            )}
          </Paper>
        </Box>
      )}
    </Container>
  );
};

const getDefaultHelpContent = () => `# SeraVault Help

## Getting Started

### Uploading Files
1. Click the **+** button (bottom-right) and select **Upload Files**
2. Choose one or more files — they're encrypted automatically before upload

### Creating a Form
Click **+** → **New Form**, pick a template (or start blank), fill in your fields, and Save.

### Starting a Chat
Click **+** → **New Chat**, select contacts, and send encrypted messages or files.

## Sharing

### Share Files or Folders
1. Right-click a file or folder → **Share**
2. Choose a permission level for new people: **Read only**, **Can edit**, or **Full control**
3. Select contacts to share with

### Permission Levels
- **Read only** — view only; can't change, share, or delete
- **Can edit** — view and change contents; can't share or delete
- **Full control** — edit and re-share (read-only); can't delete
- **Owner (you)** — everything, including delete and transferring ownership

Only the owner can grant edit/full control, change someone's level, or delete. People shared with before this feature start at Read only.

## Security

### End-to-End Encryption
Every file is encrypted on your device before upload. Only you and the people you share with can decrypt them. The server never sees your data.

### Post-Quantum Protection
SeraVault uses ML-KEM-768 (NIST-standardized) to protect against future quantum-computer attacks.

## Profile & Keys
Visit your **Profile** to change your passphrase, set up biometric or hardware-key unlock, export your private key as a backup, or manage your account.
`;

export default HelpPage;
