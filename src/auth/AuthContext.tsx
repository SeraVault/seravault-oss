import { createContext, useContext, useEffect, useState } from 'react';
import { backendService, type User } from '../backend/BackendService';
import { PushService } from '../services/pushService';
import { endLocalSession } from '../services/localCleanup';
import { IS_IOS_APP } from '../utils/platform';

interface AuthContextType {
  user: User | null;
  loading: boolean;
  logout: () => Promise<void>;
  /** Re-read the signed-in user after linking or unlinking a sign-in method. */
  refreshUser: () => void;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  loading: true,
  logout: async () => {},
  refreshUser: () => {},
});

export const AuthProvider = ({ children }: { children: React.ReactNode }) => {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  // Linking a provider does not fire onAuthStateChanged, so `user` would keep
  // its old email and providers until the next page load.
  const refreshUser = () => setUser(backendService.auth.getCurrentUser());

  const logout = async () => {
    try {
      await endLocalSession(user?.uid, 'user_logout');
    } catch (error) {
      console.error('Logout error:', error);
      // Fall through to the redirect regardless.
    } finally {
      // Drop the JS realm entirely so no lingering closure/timer can retain key
      // material after sign-out. Guaranteed to run even if cleanup above failed.
      if (typeof window !== 'undefined') {
        window.location.assign('/login');
      }
    }
  };


  useEffect(() => {
    console.log('[AuthContext] Setting up auth state listener');
    const unsubscribe = backendService.auth.onAuthStateChanged(async (user) => {
      console.log('[AuthContext] Auth state changed:', user ? { uid: user.uid, email: user.email } : null);
      console.log('[AuthContext] Auth state change count:', (window as any).__authStateChangeCount = ((window as any).__authStateChangeCount || 0) + 1);

      // If user is null (logged out), set user and stop loading immediately
      if (!user) {
        setUser(null);
        setLoading(false);
        return;
      }

      // User is authenticated - refresh the ID token before setting user so
      // The database queries don't race auth readiness. This is an ONLINE-only
      // optimization: refreshAuthToken() forces a network token refresh
      // (getIdToken(true) → securetoken.googleapis.com), which HANGS offline
      // with no client timeout and would keep the whole app on the loading
      // screen forever. So skip it when offline, and never let it block boot:
      // bound it with a timeout and continue regardless.
      if (typeof navigator === 'undefined' || navigator.onLine !== false) {
        try {
          await Promise.race([
            backendService.auth.refreshAuthToken(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('token-refresh-timeout')), 4000)),
          ]);
          console.log('[AuthContext] Auth token refreshed and propagated');
          // Small delay to let the token propagate to the database's backend.
          await new Promise(resolve => setTimeout(resolve, 150));
        } catch (error) {
          console.warn('[AuthContext] Token refresh skipped/failed (continuing):', error);
          // Continue anyway — partial functionality beats a blocked boot.
        }
      } else {
        console.log('[AuthContext] Offline — using cached auth token, skipping forced refresh');
      }

      // Now it's safe to set the user - auth token is ready for the database
      setUser(user);
      setLoading(false);

      // Ensure user profile exists for OAuth sign-ins (Google, Apple, etc.)
      // Run this in the background without blocking
      const profileChecked = sessionStorage.getItem(`profile_checked_${user.uid}`);

      if (!profileChecked) {
        // Only check profile on first auth state change
        (async () => {
          try {
            const { ensureUserProfile } = await import('../database');
            await ensureUserProfile(user.uid, user.email, user.displayName);

            // Mark profile as checked for this session
            sessionStorage.setItem(`profile_checked_${user.uid}`, 'true');
          } catch (error) {
            console.error('Failed to ensure user profile:', error);
          }
        })();
      } else {
        console.log('[AuthContext] Profile already checked this session, skipping');
      }

      // Initialize push in the background without blocking.
      // Skip on the iOS native app (WKWebView) — web push is not supported there.
      if (!IS_IOS_APP && PushService.isSupported()) {
        const notificationsEnabled = localStorage.getItem(`notifications_${user.uid}`) !== 'false';

        if (notificationsEnabled) {
          console.log('🔔 Initializing push for user...');
          PushService.initialize(user.uid).catch(error => {
            console.error('Failed to initialize push:', error);
          });
        } else {
          console.log('🔕 Notifications disabled by user preference');
        }
      }
    });

    return () => unsubscribe();
  }, []);

  return (
    <AuthContext.Provider value={{ user, loading, logout, refreshUser }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);
export { AuthContext };
