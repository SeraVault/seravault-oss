# SeraVault

Your digital safe deposit box. SeraVault is a post-quantum encrypted vault for storing passwords, credit cards, bank accounts, identity documents, secure notes, Wi-Fi credentials, and sensitive files — protected from fire, flood, theft, and unauthorized access.

All encryption and decryption happens on the user's device. No plaintext ever leaves the browser.

This is the open source edition, for running on your own [Supabase](https://supabase.com/) (hosted, or on your own servers). There are no plans, quotas or usage metering: everyone can store as much as your server holds.

---

## Features

- **Post-quantum encryption** — ML-KEM-768 (CRYSTALS-Kyber) key pairs with Argon2id passphrase-based key derivation
- **Encrypted file storage** — Upload, organize, and share files with end-to-end encryption
- **Secure forms** — Built-in templates for passwords, credit cards, bank accounts, identities, Wi-Fi credentials, OTP codes, and secure notes
- **Custom form builder** — Create your own encrypted form templates
- **Encrypted chat** — End-to-end encrypted messaging between contacts
- **Contact sharing** — Share encrypted files and forms with trusted contacts
- **Folder organization** — Hierarchical folders with per-folder encryption
- **Archive** — Archive files and forms without deleting them
- **Favorites** — Star frequently accessed items
- **Tagging** — Tag files and forms for cross-folder organization
- **Full-text search** — Deep index for searching inside encrypted content
- **Biometric unlock** — WebAuthn PRF extension for hardware-backed passphrase storage (fingerprint, Face ID, hardware keys)
- **Push notifications** — Web push for shared file approvals and contact activity
- **Import / Export** — Bulk import from JSON, export encrypted data
- **Progressive Web App** — Installable on desktop and mobile, offline-capable service worker, Web Share Target
- **Internationalization** — English, Spanish, French, German

---

## Security Architecture

SeraVault uses a layered, zero-knowledge encryption model:

| Layer | Algorithm | Purpose |
|---|---|---|
| Key pair | ML-KEM-768 (CRYSTALS-Kyber) | Asymmetric encryption of file keys |
| Key derivation | Argon2id (64 MB, 3 iterations) | Passphrase → symmetric key |
| Symmetric encryption | AES-256-GCM | File content, metadata, private key at rest |
| Passphrase wrapping | ChaCha20-Poly1305 | Protects the key that encrypts the private key |
| Biometric binding | WebAuthn PRF extension | Hardware-backed key storage |

**Key design principles:**
- Private keys are encrypted with Argon2id before being stored — the server never sees the plaintext private key
- Each file is encrypted with a unique random key; that key is then encrypted with the recipient's ML-KEM-768 public key
- File names, sizes, and metadata are encrypted separately from content
- Argon2id hashing runs in a dedicated Web Worker to keep the UI thread responsive
- All cryptography is implemented via `@noble/post-quantum`, `@noble/ciphers`, and `@noble/hashes` — open source libraries

---

## Tech Stack

| Area | Technology |
|---|---|
| Frontend | React 19, TypeScript, Vite 7 |
| UI | Material UI v7 |
| Routing | React Router v7 |
| Crypto | @noble/post-quantum, @noble/ciphers, @noble/hashes |
| Offline storage | Dexie (IndexedDB) |
| i18n | i18next, react-i18next |
| Testing | Vitest, Playwright |
| Backend | Supabase (Postgres, Auth, Storage, one Edge Function) |
| PWA | Custom service worker, Workbox Window |
| Rich text | Quill, @uiw/react-md-editor |

---

## Project Structure

```
src/
├── auth/           # Auth context, route guards (ProtectedRoute, ProfileCheck)
├── backend/        # Supabase backend, with the offline copy and sync in supabase/
├── components/     # Shared UI components
├── constants/      # Auth config, storage keys
├── context/        # React contexts (clipboard, loading, recents, metadata, import)
├── crypto/         # quantumSafeCrypto.ts — all ML-KEM-768, AES-GCM and ChaCha20 primitives
├── hooks/          # Custom React hooks (file upload, global file index, image attachments, etc.)
├── i18n/           # Translation files (en, es, fr, de)
├── pages/          # Top-level page components
├── services/       # Business logic (key management, file encryption, permissions, etc.)
├── theme/          # MUI theme configuration
├── types/          # Shared TypeScript types
├── utils/          # Utilities (form files, password strength, biometric auth, etc.)
└── workers/        # Web Workers (argon2.worker.ts — off-thread key derivation)

public/
├── sw.js           # Service worker (cache strategy, stale chunk recovery)
└── manifest.json   # PWA manifest

supabase/
├── migrations/     # Database: documents, access rules, sync, notifications
├── functions/      # vault-worker, which sends mail and push messages
└── email-templates/

tests/              # Unit, access-rule, server and browser tests
```

---

## Getting Started

You need Node.js 20+, npm 10+ and a Supabase project (see [Deployment](#deployment)).

```bash
npm install
cp .env.example .env    # then fill in VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY
npm run dev
```

### Tests

```bash
npm run test:run        # unit tests
npm run test:supabase   # access rules, server functions and sync (needs Docker)
npm run test:e2e        # the app in a browser (needs Docker, and once: npx playwright install chromium)
```

The last two start a throwaway local Supabase of their own; `npm run test:supabase:stop` removes it.

---

## Environment Variables

Everything is explained in `.env.example`. The app itself needs:

| Variable | Description |
|---|---|
| `VITE_SUPABASE_URL` | URL of your Supabase project |
| `VITE_SUPABASE_ANON_KEY` | Its public (anon) key |
| `VITE_APP_URL` | Address the app is served from, used in invitation links |
| `VITE_OAUTH_PROVIDERS` | Optional: sign-in providers you enabled, such as `google,github` |
| `VITE_VAPID_PUBLIC_KEY` | Optional: turns on push notifications |

---

## Deployment

**How it works.** Documents live in one Postgres table that clients cannot reach directly. Every read and write goes through a few database functions that enforce the access rules. See `supabase/migrations/20261229000000_vault_documents.sql`.

**Offline first.** Each device keeps its own copy of the (encrypted) documents its user can see. The app reads from that copy, queues changes made without a connection, and delivers them in order later, fetching only what changed in the meantime. If two devices change the same field, the last one to arrive wins. File contents are available offline once opened or saved for offline use. See `src/backend/supabase/`.

### 1. Create a Supabase project

Create one at the [Supabase Dashboard](https://app.supabase.com/) or [host it yourself](https://supabase.com/docs/guides/self-hosting/docker), then install the [CLI](https://supabase.com/docs/guides/cli) and run `supabase login`.

### 2. Set up sign-in

Under **Authentication** in the dashboard (`supabase/config.toml` shows the same settings):

| Setting | Value | Why |
|---|---|---|
| Confirm email | **off** | SeraVault sends its own verification mail |
| Allow manual linking | on | People can add and remove ways of signing in |
| Site URL | the app's URL | Also add `<app URL>/**` to the redirect URLs |
| Email template "Reset password" | `supabase/templates/recovery.html` | Works on any device |
| SMTP settings | your mail server | For password reset mail |
| Phone and OAuth providers | as you like | List OAuth ones in `VITE_OAUTH_PROVIDERS` |

### 3. Configure and deploy

Fill in the deployment part of `.env` too, then:

```bash
./deploy-supabase.sh all         # everything below, in order
./deploy-supabase.sh secrets     # settings for the mail and push worker
./deploy-supabase.sh db          # database
./deploy-supabase.sh functions   # mail and push worker
./deploy-supabase.sh app-build   # the app, into dist/
```

The app build only allows connections to your own Supabase URL if your web host reads `dist/_headers` (Cloudflare Pages and Netlify do). With another host, send the same headers yourself.

On your own servers, apply the migrations with `supabase db push --db-url <connection string>`, copy `supabase/functions/vault-worker` to `volumes/functions/`, give the functions container the variables listed at the top of its `index.ts`, and register it once:

```bash
curl -X POST -H "x-worker-secret: $WORKER_SECRET" -d '{"setup":true}' https://<your supabase>/functions/v1/vault-worker
```

### 4. Before you open it to the public

The terms people accept at signup are SeraVault's own: `landing/terms-of-service.html`, with translations in `landing/es` and `landing/fr`. Replace them with yours.

Signup is open to anyone who can reach the app, and this edition has no bot check of its own. Check the rate limits under **Authentication** in Supabase, or turn signups off there once your people have accounts. Leave Supabase's CAPTCHA protection off: the app does not send the token it needs.

---

## PWA

SeraVault is a fully installable PWA:

- **Service worker** — Caches static assets, serves the app shell offline, and handles stale chunk recovery on deploy
- **Web Share Target** — Accepts shared files, images, and URLs from the OS share sheet
- **App shortcuts** — Quick actions for Upload, New Password, New Credit Card from the home screen
- **Display** — Standalone (no browser chrome), with Window Controls Overlay on desktop

The service worker version is automatically incremented by `scripts/increment-sw-version.cjs` on each build.

---

## Internationalization

Supported languages: **English**, **Spanish**, **French**, **German**

Translation files are in `src/i18n/locales/`. Language is detected automatically from the browser and can be changed in the user profile. The selected language is persisted in the user profile for consistency across devices.

---

## Biometric Authentication

SeraVault supports passwordless unlock via the **WebAuthn PRF extension**:

- On supported devices (Touch ID, Face ID, Windows Hello, hardware security keys), the vault can be unlocked with biometrics instead of typing the passphrase
- The PRF extension derives a deterministic secret from the hardware authenticator, which is used to decrypt the private key — the passphrase never needs to be entered again on that device
- Falls back to passphrase entry on devices without PRF support

---

## License

GPL-3.0. See [LICENSE](LICENSE) for the full text.
