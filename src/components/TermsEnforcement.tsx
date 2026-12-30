// @ts-nocheck
import React, { useEffect, useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import { subscribeToUserProfile, updateUserProfile } from '../database';
import { backendService } from '../backend/BackendService';
import { useLocation } from 'react-router-dom';
import TermsAcceptanceDialog from './TermsAcceptanceDialog';

/**
 * This component checks if the current user has accepted the latest terms.
 * If not, it shows the terms acceptance dialog on app load.
 * This ensures existing users also accept terms after they've been introduced.
 */
const TermsEnforcement: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user } = useAuth();
  const location = useLocation();
  const [showTermsDialog, setShowTermsDialog] = useState(false);

  useEffect(() => {
    // Don't check on login/signup/setup pages or if no user
    // The setup/profile page is where users generate their keys, so they legitimately won't have keys yet
    if (!user || 
        location.pathname === '/login' || 
        location.pathname === '/signup' ||
        location.pathname === '/verify-email' || // comes first; it sends new users on to the terms
        location.pathname === '/profile') {
      return;
    }

    const unsubscribe = subscribeToUserProfile(user.uid, (profile) => {
      // If profile doesn't exist, don't show dialog - let auth flow handle it
      if (!profile) {
        return;
      }
      
      // Grandfather existing users: if they have encryption keys, they already went through signup
      // Only require terms acceptance for users without keys (new users in signup flow)
      if (!profile.termsAcceptedAt && !profile.publicKey) {
        setShowTermsDialog(true);
      } else {
        // Hide dialog if terms were accepted or user has keys
        setShowTermsDialog(false);
      }
    });

    return () => unsubscribe();
  }, [user, location.pathname]);

  const handleTermsAccept = async () => {
    if (!user) return;

    try {
      // Update user profile with terms acceptance
      await updateUserProfile(user.uid, {
        termsAcceptedAt: new Date().toISOString(),
      });
      
      setShowTermsDialog(false);
    } catch (error) {
      console.error('Error updating terms acceptance:', error);
    }
  };

  const handleTermsDecline = async () => {
    // If user declines, log them out
    await backendService.auth.signOut();
    setShowTermsDialog(false);
  };

  return (
    <>
      <TermsAcceptanceDialog
        open={showTermsDialog}
        onAccept={handleTermsAccept}
        onDecline={handleTermsDecline}
      />
      {children}
    </>
  );
};

export default TermsEnforcement;
