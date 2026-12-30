# Backend

| Path | What it is |
|---|---|
| `BackendInterface.ts` | Everything the app asks of a backend, and the shapes of its documents |
| `BackendService.ts` | What the rest of the app imports; passes calls to the backend |
| `SupabaseBackend.ts` | The Supabase implementation: sign-in, documents, files, account functions, push |
| `supabase/` | The device's own copy of the documents, the queue of unsent changes, and sync |

`vite.config.ts`, `vitest.config.ts` and `tsconfig.app.json` point `@backend-provider` at `SupabaseBackend.ts`. To use another backend, implement `BackendInterface`, export it as `backend` along with the other names that file exports at the end, and change the alias.
