import '@testing-library/jest-dom'

global.fetch = fetch
// Note: crypto is already available in Node.js global scope

// Provide minimal IndexedDB stub to satisfy services that initialize caches in tests
// This avoids ReferenceErrors in jsdom while keeping behavior no-op
const fakeIndexedDBOpen = vi.fn(() => {
  // IDB request objects must fire onsuccess asynchronously or callers that
  // await them (e.g. biometricAuth's idbGetCredentialIds) hang forever.
  const makeAsyncRequest = (result: unknown) => {
    const req: any = { onsuccess: undefined, onerror: undefined, result };
    setTimeout(() => {
      if (req.onsuccess) {
        req.onsuccess({ target: req } as any);
      }
    }, 0);
    return req;
  };

  const request: any = {
    result: {
      objectStoreNames: { contains: vi.fn().mockReturnValue(true) },
      close: vi.fn(),
      transaction: vi.fn(() => ({
        objectStore: vi.fn(() => ({
          get: vi.fn(() => makeAsyncRequest(undefined)),
          getAll: vi.fn(() => makeAsyncRequest([])),
          put: vi.fn(),
          delete: vi.fn(),
          clear: vi.fn(),
        })),
      })),
    },
    onsuccess: undefined,
    onerror: undefined,
    onupgradeneeded: undefined,
  };

  // Trigger success asynchronously to mimic real IndexedDB behavior
  setTimeout(() => {
    if (request.onupgradeneeded) {
      request.onupgradeneeded({ target: { result: request.result } } as any);
    }
    if (request.onsuccess) {
      request.onsuccess({ target: { result: request.result } } as any);
    }
  }, 0);

  return request;
});

// @ts-expect-error - adding to global for tests
global.indexedDB = {
  open: fakeIndexedDBOpen,
};

// Mock sign-in
const mockAuth = {
  currentUser: null,
  onAuthStateChanged: vi.fn(),
  signOut: vi.fn(),
  signInWithEmailAndPassword: vi.fn(),
  createUserWithEmailAndPassword: vi.fn(),
}

// Mock the backend used by various modules so initialization stays inert.
// NOTE: SupabaseBackend exports BOTH `supabaseBackend` and `backend` (an alias,
// see SupabaseBackend.ts). BackendService.ts constructs its singleton from
// `backend` at import time, so omitting it makes every test that touches the
// backend layer fail to load the module entirely.
// BackendService calls ~84 distinct methods on the backend. Hand-listing them
// guarantees drift: a new method makes unrelated suites fail with an opaque
// "not a function". Instead auto-stub anything not explicitly defined, so the
// mock stays complete as the interface grows. Tests needing real behaviour
// override the specific method with vi.mocked(...) or their own vi.mock.
const mockBackendTarget: Record<string, unknown> = {
  getAuthInstance: () => mockAuth,
}

const mockBackend = new Proxy(mockBackendTarget, {
  get(target, prop: string) {
    if (prop in target) return target[prop];
    // Vitest/other machinery probes these; returning a stub confuses it.
    if (prop === 'then' || typeof prop === 'symbol') return undefined;
    const stub = vi.fn().mockResolvedValue(undefined);
    target[prop] = stub;
    return stub;
  },
})

vi.mock('../src/backend/SupabaseBackend', () => ({
  supabaseBackend: mockBackend,
  backend: mockBackend,
}))

// BackendService imports through the '@backend-provider' alias, which resolves
// to the same file — but Vitest treats it as a distinct module specifier, so it
// needs its own mock registration pointing at the same object.
vi.mock('@backend-provider', () => ({
  supabaseBackend: mockBackend,
  backend: mockBackend,
}))

// Mock crypto operations
vi.mock('../src/crypto/hpkeCrypto', () => ({
  generateKeyPair: vi.fn(),
  encryptData: vi.fn(),
  decryptData: vi.fn(),
  encryptForMultipleRecipients: vi.fn(),
  decryptFileContent: vi.fn(),
  encryptMetadata: vi.fn(),
  decryptMetadata: vi.fn(),
  hexToBytes: vi.fn(),
  bytesToHex: vi.fn(),
}))

vi.mock('../src/crypto/postQuantumCrypto', () => ({
  encryptString: vi.fn(),
  decryptString: vi.fn(),
  encryptMetadata: vi.fn(),
  decryptMetadata: vi.fn(),
  generateKeyPair: vi.fn(),
}))

// Mock React Router
vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: '/', search: '' }),
  Link: ({ children, to }: any) => ({ type: 'a', props: { href: to, children } }),
  BrowserRouter: ({ children }: any) => ({ type: 'div', props: { children } }),
  Routes: ({ children }: any) => ({ type: 'div', props: { children } }),
  Route: ({ element }: any) => ({ type: 'div', props: { children: element } }),
}))
