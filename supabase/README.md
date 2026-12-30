# SeraVault on Supabase

Setup and deployment are described in the [main README](../README.md#deployment).

| Path | What it is |
|---|---|
| `migrations/20261229000000_vault_documents.sql` | Everything the app uses: document table, access rules, change feed for offline sync, notifications, account functions |
| `migrations/2025*.sql` | The first version of the schema. Only its storage bucket and upload rules are still in use; its tables are closed to clients |
| `functions/vault-worker` | Sends mail and push messages the database has queued |
| `email-templates/` | The mails it sends. `scripts/build-supabase-templates.cjs` puts them into `vault-worker/templates.gen.ts` |
| `templates/recovery.html` | Password reset mail, sent by Supabase Auth |
| `config.toml` | Settings for local use, and a reference for the dashboard |

The access rules are in `sv.check_write` (who can write) and `sv.readers` (who can read). `npm run test:supabase` tests them.
