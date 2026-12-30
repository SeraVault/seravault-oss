# Email templates

The mails the `vault-worker` function sends: `invitation-email`, `contact-request-email` and `email-verification`, each in English and with `-de`, `-es` and `-fr` versions.

- `{{name}}` is replaced by a value, always escaped.
- `{{appUrl}}` and `{{supportEmail}}` come from `VITE_APP_URL` and `SUPPORT_EMAIL`.
- `{{#if name}}…{{/if}}` keeps its contents only if the value is set.

After a change, `./deploy-supabase.sh functions` builds the templates into the function and deploys it. Mail programs support little CSS: keep styles inline or in one `<style>` block, and avoid flexbox, grid and scripts.
