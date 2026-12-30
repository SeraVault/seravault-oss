/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

// Build timestamp injected by Vite
declare const __BUILD_TIMESTAMP__: string;

declare module '@backend-provider' {
  import { BackendInterface, UserProfile } from './backend/BackendInterface';
  export const backend: BackendInterface;
  /** Resolves once every local change has reached the server. */
  export const waitForDatabaseSync: () => Promise<void>;
  export const getUserProfileFromServer: (userId: string) => Promise<UserProfile | null>;
}
