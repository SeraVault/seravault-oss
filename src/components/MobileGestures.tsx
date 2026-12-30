import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Snackbar, Alert } from '@mui/material';
import { useTranslation } from 'react-i18next';

/**
 * Global mobile-gesture / back-navigation handling for the PWA.
 *
 * The Android system back gesture (right-edge swipe) and hardware back button
 * fire history.back() -> popstate. main.tsx seeds a same-URL guard "sentinel"
 * so a back-gesture never lands on an unpredictable entry (e.g. /login ->
 * logout, or app-close), and delegates the decision to window.__pwaHandleBack,
 * which we own here. Layered behavior, most-specific first:
 *
 *   1. A dismissible dialog is open -> close that dialog only (dispatch Escape;
 *      dialogs that block escape, e.g. the unlock screen, correctly stay open).
 *   2. Not on the root screen       -> navigate back one in-app screen, using an
 *      explicit in-memory route stack so we never land on /login or log out.
 *   3. On the root screen           -> "press back again to exit": first back
 *      shows a brief toast and re-arms; a second back within EXIT_WINDOW_MS
 *      allows the OS to close the app (native behavior).
 *
 * We track our own route stack rather than juggling browser history entries,
 * so back is deterministic regardless of how the guard sentinel interleaves.
 */

const EXIT_WINDOW_MS = 2000;
const ROOT_PATH = '/';
// Routes we must never "go back" into (would trigger auth redirects / logout).
const UNSAFE_BACK_TARGETS = ['/login', '/signup', '/verify-email'];

export default function MobileGestures() {
  const location = useLocation();
  const navigate = useNavigate();
  const { t } = useTranslation();
  const [showExitToast, setShowExitToast] = useState(false);

  // In-app route stack (most recent last). Updated on every route change.
  const stackRef = useRef<string[]>([location.pathname]);

  useEffect(() => {
    const stack = stackRef.current;
    const top = stack[stack.length - 1];
    const path = location.pathname;
    if (path === top) return;

    // If we navigated back to the entry just below the top, pop (don't grow the
    // stack on back). Otherwise it's a forward navigation — push.
    if (stack.length >= 2 && stack[stack.length - 2] === path) {
      stack.pop();
    } else {
      stack.push(path);
    }
  }, [location.pathname]);

  useEffect(() => {
    let exitArmed = false;
    let exitTimer: number | undefined;

    const findTopDismissibleDialog = (): HTMLElement | null => {
      const dialogs = Array.from(
        document.querySelectorAll<HTMLElement>('.MuiDialog-root [role="dialog"]')
      );
      return dialogs[dialogs.length - 1] ?? null;
    };

    const closeDialog = (dialog: HTMLElement) => {
      // MUI binds Escape as onKeyDown on the modal root, so the event must
      // bubble through it. Dispatch to the focused element if it's inside the
      // dialog (normal — MUI traps focus), else to the dialog element itself.
      const escape = new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        keyCode: 27,
        which: 27,
        bubbles: true,
        cancelable: true,
      });
      const focused = document.activeElement;
      const target = focused && dialog.contains(focused) ? focused : dialog;
      target.dispatchEvent(escape);
    };

    // Find the nearest safe screen below the current one in our route stack.
    const previousSafeRoute = (): string | null => {
      const stack = stackRef.current;
      for (let i = stack.length - 2; i >= 0; i--) {
        if (!UNSAFE_BACK_TARGETS.includes(stack[i])) return stack[i];
      }
      return null;
    };

    // Returns true if the gesture was handled (app stays alive — main.tsx
    // re-arms the guard sentinel), false to let the pending pop stand so the OS
    // closes the app. This handler must NOT push its own sentinel; main.tsx
    // owns re-arming so there's exactly one guard entry at all times.
    const handleBack = (): boolean => {
      // 1. Close the top dialog, if any — this is the common case and must work
      //    in every context (installed PWA, browser tab, desktop).
      const dialog = findTopDismissibleDialog();
      if (dialog) {
        closeDialog(dialog);
        return true;
      }

      const path = stackRef.current[stackRef.current.length - 1] ?? window.location.pathname;

      // 2. Not at the root — navigate back one in-app screen (guarded so we
      //    never land on an auth route). We navigate with { replace: true } so
      //    we don't push a NEW real entry on top of the guard sentinel (which
      //    would break the "current entry is always a sentinel" invariant);
      //    main.tsx re-pushes the sentinel after we return true.
      if (path !== ROOT_PATH) {
        const prev = previousSafeRoute();
        if (prev != null) {
          stackRef.current.pop();
          navigate(prev, { replace: true });
          return true;
        }
        // No safe previous screen: go home instead of exiting from a deep link.
        navigate(ROOT_PATH, { replace: true });
        return true;
      }

      // 3. At the root — "press back again to exit".
      if (exitArmed) {
        exitArmed = false;
        setShowExitToast(false);
        if (exitTimer) window.clearTimeout(exitTimer);
        return false; // allow the OS to close the app
      }

      exitArmed = true;
      setShowExitToast(true);
      exitTimer = window.setTimeout(() => {
        exitArmed = false;
        setShowExitToast(false);
      }, EXIT_WINDOW_MS);
      return true;
    };

    (window as any).__pwaHandleBack = handleBack;

    return () => {
      if ((window as any).__pwaHandleBack === handleBack) {
        delete (window as any).__pwaHandleBack;
      }
      if (exitTimer) window.clearTimeout(exitTimer);
    };
  }, [navigate]);

  return (
    <Snackbar
      open={showExitToast}
      autoHideDuration={EXIT_WINDOW_MS}
      onClose={() => setShowExitToast(false)}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
    >
      <Alert severity="info" variant="filled" sx={{ width: '100%' }}>
        {t('appExit.pressBackAgain', 'Press back again to exit')}
      </Alert>
    </Snackbar>
  );
}
