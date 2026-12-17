/**
 * Org branding (doc 12 PR-D, dark behind VITE_ORG_BRANDING).
 *
 * The login / auth-me response includes the user's organizations (branding
 * fields only). The dashboard renders the primary org's logo + name beside
 * the MedComm mark — "MedComm for Weill Cornell Medicine". Enforcement is
 * always server-side; this module is presentation only.
 */

import { features } from '../config/features';

export interface OrgBranding {
  id: string;
  slug: string | null;
  name: string;
  brandName: string;
  logoUrl: string | null;
}

const SELECTED_ORG_KEY = 'selectedOrgId';

function readOrganizations(): OrgBranding[] {
  try {
    const raw = localStorage.getItem('user');
    if (!raw) return [];
    const user = JSON.parse(raw) as { organizations?: OrgBranding[] };
    return Array.isArray(user.organizations) ? user.organizations : [];
  } catch {
    return [];
  }
}

/**
 * The org whose branding the dashboard shows: the admin-selected org when
 * set (platform users switching views), else the user's single org, else
 * null (multi-org user with no selection, or branding flag off → MedComm).
 */
export function getActiveOrgBranding(): OrgBranding | null {
  if (!features.orgBranding) return null;
  const organizations = readOrganizations();
  if (organizations.length === 0) return null;
  const selectedId = localStorage.getItem(SELECTED_ORG_KEY);
  if (selectedId) {
    const selected = organizations.find((org) => org.id === selectedId);
    if (selected) return selected;
  }
  return organizations.length === 1 ? organizations[0] : null;
}

export function listUserOrganizations(): OrgBranding[] {
  if (!features.orgBranding) return [];
  return readOrganizations();
}

export function setSelectedOrg(orgId: string | null): void {
  if (orgId) localStorage.setItem(SELECTED_ORG_KEY, orgId);
  else localStorage.removeItem(SELECTED_ORG_KEY);
}
