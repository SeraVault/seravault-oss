import React, { useEffect, useState } from 'react';
import { useAuth } from './AuthContext';
import { getUserProfile } from '../database';
import { Navigate, Outlet, useOutletContext } from 'react-router-dom';
import { Box, CircularProgress } from '@mui/material';

const ProfileCheck: React.FC = () => {
  const { user } = useAuth();
  const [hasProfile, setHasProfile] = useState(false);
  const [loading, setLoading] = useState(true);
  // When the profile can't be read while offline, we don't know if it exists —
  // redirecting to /setup would be wrong (and /setup won't work offline). Track
  // this so we let the user through to their cached content instead.
  const [offlineUnknown, setOfflineUnknown] = useState(false);

  // Get context from parent (PersistentLayout) to pass through to children
  const context = useOutletContext();

  useEffect(() => {
    if (!user) {
      setLoading(false);
      return;
    }

    // Use a one-time fetch instead of a realtime subscription.
    // A subscription can fire with stale/cached null data from the database's local
    // cache before the server responds, causing a false redirect to /setup.
    let cancelled = false;
    getUserProfile(user.uid).then((profile) => {
      if (cancelled) return;
      console.log('ProfileCheck: Received profile', { 
        exists: !!profile, 
        hasPublicKey: !!profile?.publicKey,
        uid: user.uid 
      });
      setHasProfile(!!(profile && profile.publicKey));
      setLoading(false);
    }).catch((err) => {
      if (cancelled) return;
      console.warn('ProfileCheck: Error fetching profile, will retry', err);
      // On error (e.g. auth token not yet propagated), retry after a short delay
      setTimeout(() => {
        if (cancelled) return;
        getUserProfile(user.uid).then((profile) => {
          if (cancelled) return;
          setHasProfile(!!(profile && profile.publicKey));
          setLoading(false);
        }).catch(() => {
          if (cancelled) return;
          // Offline: we can't confirm the profile. Don't bounce to /setup (it
          // won't work offline and would strand a real user) — let them through
          // to whatever cached content they have.
          if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            setOfflineUnknown(true);
          } else {
            setHasProfile(false);
          }
          setLoading(false);
        });
      }, 1000);
    });

    return () => { cancelled = true; };
  }, [user]);

  if (loading) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100vh' }}>
        <CircularProgress />
      </Box>
    );
  }

  // Only redirect to /setup when we actually confirmed there's no profile.
  // If we're offline and couldn't confirm, fall through to the app.
  if (!hasProfile && !offlineUnknown) {
    return <Navigate to="/setup" />;
  }

  // Forward the context to child routes
  return <Outlet context={context} />;
};

export default ProfileCheck;
