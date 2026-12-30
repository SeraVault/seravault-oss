/**
 * Shared form/template icon resolution.
 *
 * Two lookup paths exist because two different callers know two different things:
 *
 *  - The form PICKER (FormBuilder) has a full FormTemplate and knows its `icon`
 *    STRING (e.g. 'CreditCard'), so it resolves via TEMPLATE_ICONS.
 *  - Every FILE surface (tile view, table, info dialog) only has a filename like
 *    `MyCard.credit_card.form`, from which getFormTypeFromFilename() yields the
 *    templateId (`credit_card`). Those resolve via TEMPLATE_ID_ICONS.
 *
 * TEMPLATE_ID_ICONS is derived from the built-in templates at module load rather
 * than hand-maintained, so adding a template to embeddedTemplates.ts automatically
 * gives its saved form files the right icon — no second list to keep in sync.
 */
import type { SvgIconComponent } from '@mui/icons-material';
import {
  AccountBalance,
  AccountBalanceWallet,
  AirplanemodeActive,
  Assignment,
  Business,
  CardMembership,
  ContactEmergency,
  Copyright,
  CreditCard,
  Description,
  Diversity3,
  Dns,
  DriveEta,
  EnhancedEncryption,
  Extension,
  Flight,
  FlightTakeoff,
  Gavel,
  HomeWork,
  Inventory2,
  Key,
  Language,
  LocalHospital,
  Lock,
  Person,
  Pets,
  Policy,
  ReceiptLong,
  School,
  Security,
  SecurityUpdate,
  Stars,
  StickyNote2,
  Storage,
  Terminal,
  VerifiedUser,
  VpnKey,
  Wifi,
  WorkspacePremium,
} from '@mui/icons-material';
import { getBuiltInFormTemplates } from './embeddedTemplates';
import { getFormTypeFromFilename } from './formFiles';

/**
 * MUI's own icon type — callers pass `sx`, `color`, `fontSize` etc., and
 * FileTable assigns these into a variable typed as an MUI icon, so anything
 * narrower (e.g. ComponentType<{sx?: object}>) fails to typecheck.
 */
export type FormIconComponent = SvgIconComponent;

/**
 * Fallback for the TEMPLATE PICKER — an unknown/custom template is "some
 * extension", matching the picker's long-standing appearance.
 */
export const DEFAULT_FORM_ICON: FormIconComponent = Extension;

/**
 * Fallback for FORM FILES in file lists. Deliberately different from
 * DEFAULT_FORM_ICON: a saved form whose category is missing or unrecognized
 * should still read as a form (the generic icon these surfaces used before
 * per-type icons existed), not as a generic extension.
 */
export const DEFAULT_FORM_FILE_ICON: FormIconComponent = Assignment;

/**
 * Keyed by the template's `icon` STRING as written in embeddedTemplates.ts.
 * Anything unmapped falls back to DEFAULT_FORM_ICON.
 */
export const TEMPLATE_ICONS: Record<string, FormIconComponent> = {
  AccountBalance,
  AccountBalanceWallet,
  AirplanemodeActive,
  Business,
  CardMembership,
  ContactEmergency,
  Copyright,
  CreditCard,
  Description,
  Diversity3,
  Dns,
  DriveEta,
  EnhancedEncryption,
  Flight,
  FlightTakeoff,
  Gavel,
  HomeWork,
  Inventory2,
  Key,
  Language,
  License: VpnKey, // software license
  LocalHospital,
  Lock,
  Person,
  Pets,
  Policy,
  ReceiptLong,
  School,
  Security,
  SecurityUpdate,
  Stars,
  StickyNote2,
  Storage,
  Terminal,
  VerifiedUser,
  VpnKey, // VPN credentials
  Wifi,
  WorkspacePremium,
};

/**
 * Saved form files encode the template's CATEGORY, not its templateId:
 * generateDocumentName() in formFiles.ts builds `${title}.${category}.form`
 * (e.g. `My Visa.Finance.form`). Categories are coarser than templateIds —
 * 16 categories across 38 built-in templates — so a category maps to a
 * representative glyph rather than a per-template one.
 *
 * Categories with exactly one template use that template's own icon; shared
 * categories get the glyph that best represents the group as a whole. Keys are
 * matched case-insensitively so filename casing can't cause a miss.
 */
const CATEGORY_ICONS: Record<string, FormIconComponent> = {
  finance: AccountBalance,        // credit_card, bank_account, insurance, tax, property
  credentials: Lock,              // password
  notes: StickyNote2,             // secure_note
  personal: Person,               // identity, vehicle, emergency contacts, pets, warranty
  network: Wifi,                  // wifi_network, vpn_credentials
  crypto: AccountBalanceWallet,   // crypto_wallet
  health: LocalHospital,          // medical_record
  legal: Gavel,                   // legal_document, will, POA, IP, digital_legacy
  software: VpnKey,               // software_license
  developer: Terminal,            // api_credentials, ssh_key, database_credentials
  infrastructure: Dns,            // server_credentials
  security: Security,             // encryption_keys, two_factor_backup
  web: Language,                  // domain_registration
  business: Business,             // business_license, membership, loyalty
  travel: Flight,                 // passport, travel_visa, frequent_flyer
  education: School,              // professional_license, education_record
};

/**
 * templateId -> icon component, derived from the built-in templates so it can
 * never drift from them. Built lazily and memoized: getBuiltInFormTemplates()
 * is called without a translate fn (we only read `templateId`/`icon`, never
 * user-facing strings, so no i18n is needed here).
 *
 * This is the PREFERRED lookup — it is per-template and therefore more specific
 * than CATEGORY_ICONS — but current filenames only carry the category, so in
 * practice most file-list lookups resolve via the category map above.
 */
let templateIdIcons: Record<string, FormIconComponent> | null = null;

function getTemplateIdIcons(): Record<string, FormIconComponent> {
  if (templateIdIcons) return templateIdIcons;

  const map: Record<string, FormIconComponent> = {};
  try {
    const builtIns = getBuiltInFormTemplates();
    for (const template of Object.values(builtIns)) {
      const id = template?.templateId;
      const iconName = template?.icon;
      if (!id || !iconName) continue;
      const component = TEMPLATE_ICONS[iconName];
      if (component) map[id] = component;
    }
  } catch (error) {
    // Never let icon resolution break a file list; fall back to the default.
    console.warn('[formIcons] Failed to derive template icon map:', error);
  }

  templateIdIcons = map;
  return map;
}

/** Resolve an icon from a template's `icon` string (form picker path). */
export function getIconForTemplateIcon(iconName?: string): FormIconComponent {
  if (!iconName) return DEFAULT_FORM_ICON;
  return TEMPLATE_ICONS[iconName] ?? DEFAULT_FORM_ICON;
}

/**
 * Resolve an icon from the segment embedded in a form filename.
 *
 * That segment is normally a CATEGORY (`Finance`), but templateId (`credit_card`)
 * is accepted and preferred so forms saved with a more specific type — now or in
 * future — get their exact glyph. Falls back to the generic form icon.
 */
export function getIconForFormType(formType?: string | null): FormIconComponent {
  if (!formType) return DEFAULT_FORM_FILE_ICON;
  const byTemplateId = getTemplateIdIcons()[formType];
  if (byTemplateId) return byTemplateId;
  return CATEGORY_ICONS[formType.toLowerCase()] ?? DEFAULT_FORM_FILE_ICON;
}

/**
 * Resolve an icon straight from a form filename (`MyCard.credit_card.form`).
 * Falls back to the generic form icon for unrecognized categories and for
 * legacy files saved without a category segment.
 */
export function getIconForFormFile(fileName: string): FormIconComponent {
  return getIconForFormType(getFormTypeFromFilename(fileName));
}
