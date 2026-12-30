#!/usr/bin/env node
/**
 * Copy the email templates into the vault-worker function, which has
 * no files of its own at run time. Run by deploy-supabase.sh and the tests.
 */
const fs = require('fs');
const path = require('path');

const from = path.join(__dirname, '../supabase/email-templates');
const to = path.join(__dirname, '../supabase/functions/vault-worker/templates.gen.ts');
const wanted = /^(invitation-email|contact-request-email|email-verification)(-[a-z]{2})?\.html$/;

const templates = Object.fromEntries(fs.readdirSync(from).filter(f => wanted.test(f)).sort()
  .map(f => [f.replace('.html', ''), fs.readFileSync(path.join(from, f), 'utf8')]));
fs.writeFileSync(to, '// Made by scripts/build-supabase-templates.cjs from supabase/email-templates. Do not edit.\n'
  + `export const templates: Record<string, string> = ${JSON.stringify(templates, null, 1)};\n`);
console.log(`Wrote ${Object.keys(templates).length} templates to ${path.relative(process.cwd(), to)}`);
