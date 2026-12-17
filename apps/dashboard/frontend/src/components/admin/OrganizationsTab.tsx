/**
 * Admin → Organizations (doc 12 PR-E).
 *
 * Platform-admin view of the tenant orgs: who belongs where (member lists,
 * add/remove by email), patient counts, branding preview, and the
 * unassigned-users checklist that must be empty before FEATURE_ORG_ISOLATION
 * flips (unassigned users see nothing once isolation is on).
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { apiFetch } from '../../api';
import { Spinner } from '../command-center/primitives';

interface OrgSummary {
  id: string;
  slug: string | null;
  name: string;
  type: string;
  brandName: string | null;
  logoUrl: string | null;
  isActive: boolean;
  memberCount: number;
  patientCount: number;
}

interface OrgMember {
  id: string;
  userId: string;
  role: string;
  status: string;
  email: string | null;
  userName: string | null;
  userRole: string | null;
}

interface UnassignedUser {
  id: string;
  email: string;
  name: string;
  role: string;
}

interface PendingInvite {
  id: string;
  email: string;
  role: string;
  expiresAt: string;
  inviteUrl?: string;
}

const MEMBER_ROLES = ['clinician', 'case_manager', 'admin'];

export default function OrganizationsTab() {
  const [organizations, setOrganizations] = useState<OrgSummary[]>([]);
  const [unassigned, setUnassigned] = useState<UnassignedUser[]>([]);
  const [membersByOrg, setMembersByOrg] = useState<Record<string, OrgMember[]>>({});
  const [invitesByOrg, setInvitesByOrg] = useState<Record<string, PendingInvite[]>>({});
  const [inviteNotice, setInviteNotice] = useState<string | null>(null);
  const [expandedOrgId, setExpandedOrgId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [addEmail, setAddEmail] = useState('');
  const [addRole, setAddRole] = useState('clinician');
  const [busy, setBusy] = useState(false);

  const loadOrganizations = useCallback(async () => {
    try {
      setLoading(true);
      const [orgsRes, unassignedRes] = await Promise.all([
        apiFetch('/api/admin/organizations'),
        apiFetch('/api/admin/organizations/unassigned-users'),
      ]);
      setOrganizations(orgsRes.organizations ?? []);
      setUnassigned(unassignedRes.users ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load organizations');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadMembers = useCallback(async (orgId: string) => {
    const res = await apiFetch(`/api/admin/organizations/${orgId}/members`);
    setMembersByOrg((prev) => ({ ...prev, [orgId]: res.members ?? [] }));
    setInvitesByOrg((prev) => ({ ...prev, [orgId]: res.invites ?? [] }));
  }, []);

  useEffect(() => {
    void loadOrganizations();
  }, [loadOrganizations]);

  const toggleOrg = async (orgId: string) => {
    if (expandedOrgId === orgId) {
      setExpandedOrgId(null);
      return;
    }
    setExpandedOrgId(orgId);
    setAddEmail('');
    setInviteNotice(null);
    await loadMembers(orgId).catch(() => undefined);
  };

  const handleAddMember = async (orgId: string) => {
    if (!addEmail.trim()) return;
    setBusy(true);
    setInviteNotice(null);
    try {
      const res = await apiFetch(`/api/admin/organizations/${orgId}/members`, {
        method: 'POST',
        body: JSON.stringify({ email: addEmail.trim(), role: addRole }),
      });
      if (res.invited) {
        setInviteNotice(
          res.emailSent
            ? `No MedComm account for ${res.email} yet. A sign-up invite email was sent. Membership activates when they register.`
            : `No MedComm account for ${res.email} yet. Invite created, but the email could not be sent${res.emailError ? ` (${res.emailError})` : ''}. Share this link manually: ${res.inviteUrl ?? ''}`
        );
      }
      setAddEmail('');
      await Promise.all([loadMembers(orgId), loadOrganizations()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add member');
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeInvite = async (orgId: string, inviteId: string) => {
    setBusy(true);
    try {
      await apiFetch(`/api/admin/organizations/${orgId}/invites/${inviteId}`, {
        method: 'DELETE',
      });
      await loadMembers(orgId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke invite');
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveMember = async (orgId: string, userId: string) => {
    setBusy(true);
    try {
      await apiFetch(`/api/admin/organizations/${orgId}/members/${userId}`, {
        method: 'DELETE',
      });
      await Promise.all([loadMembers(orgId), loadOrganizations()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove member');
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <div className="cc-card p-8" aria-label="Loading organizations">
        <Spinner />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {error && (
        <div className="cc-banner cc-banner--error" role="alert">
          <AlertTriangle size={17} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}

      {/* Pre-flip checklist: unassigned users */}
      <div className={`cc-banner ${unassigned.length > 0 ? 'cc-banner--warn' : 'cc-banner--ok'}`} style={{ padding: '16px 18px' }}>
        {unassigned.length > 0 ? (
          <AlertTriangle size={18} className="mt-0.5 shrink-0" />
        ) : (
          <CheckCircle2 size={18} className="mt-0.5 shrink-0" />
        )}
        <div className="min-w-0">
        <p className="text-[15px] font-semibold text-[var(--cc-slate)]">
          {unassigned.length > 0
            ? `${unassigned.length} user${unassigned.length === 1 ? '' : 's'} not assigned to any organization`
            : 'Every non-platform user is assigned to an organization'}
        </p>
        <p className="mt-0.5 max-w-[95ch] text-sm text-[var(--cc-ink-soft)]">
          Once org isolation is enabled, unassigned users see an empty dashboard until assigned here.
          Platform roles (admin, developer) are cross-org and never need assignment.
        </p>
        {unassigned.length > 0 && (
          <ul className="mt-2 space-y-1 text-sm text-[var(--cc-slate)]">
            {unassigned.map((user) => (
              <li key={user.id} className="break-words">
                <span className="font-medium">{user.name}</span>{' '}
                <span className="text-[var(--cc-ink-soft)]">({user.email} · {user.role})</span>
              </li>
            ))}
          </ul>
        )}
        </div>
      </div>

      {/* Org cards */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {organizations.map((org) => (
          <button
            key={org.id}
            onClick={() => void toggleOrg(org.id)}
            aria-expanded={expandedOrgId === org.id}
            className="cc-card flex h-full flex-col justify-between p-5 text-left transition-shadow hover:shadow-[var(--cc-shadow-md)]"
            style={expandedOrgId === org.id ? { outline: '2px solid var(--cc-sky-deep)', outlineOffset: -1 } : undefined}
          >
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="truncate text-base font-semibold text-[var(--cc-slate)]">{org.name}</p>
                <p className="truncate text-[13px] text-[var(--cc-ink-soft)]">
                  {org.slug ?? 'n/a'} · {org.type}
                  {!org.isActive && ' · inactive'}
                </p>
              </div>
              {org.logoUrl && (
                <img src={org.logoUrl} alt="" className="h-8 w-auto max-w-[110px] shrink-0 object-contain" />
              )}
            </div>
            <div className="mt-5 flex w-full gap-8 border-t border-[var(--cc-line)] pt-4 text-sm">
              <span>
                <span className="cc-mono block text-xl font-semibold leading-none text-[#4E7BA6]">{org.memberCount}</span>
                <span className="mt-1 block text-[13px] text-[var(--cc-ink-soft)]">members</span>
              </span>
              <span>
                <span className="cc-mono block text-xl font-semibold leading-none text-[var(--cc-slate)]">{org.patientCount}</span>
                <span className="mt-1 block text-[13px] text-[var(--cc-ink-soft)]">patients</span>
              </span>
            </div>
          </button>
        ))}
      </div>

      {/* Member management for the expanded org */}
      {expandedOrgId && (
        <div className="cc-card p-5 sm:p-6">
          <h3 className="cc-display" style={{ fontSize: 17, fontWeight: 600, color: 'var(--cc-slate)' }}>
            Members · {organizations.find((org) => org.id === expandedOrgId)?.name}
          </h3>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input
              type="email"
              value={addEmail}
              onChange={(e) => setAddEmail(e.target.value)}
              placeholder="user@example.com"
              aria-label="Member email"
              className="w-72 max-w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm text-[var(--cc-ink)]"
            />
            <select
              value={addRole}
              onChange={(e) => setAddRole(e.target.value)}
              aria-label="Organization role"
              className="rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm text-[var(--cc-ink)]"
            >
              {MEMBER_ROLES.map((role) => (
                <option key={role} value={role}>
                  {role}
                </option>
              ))}
            </select>
            <button
              onClick={() => void handleAddMember(expandedOrgId)}
              disabled={busy || !addEmail.trim()}
              className="cc-btn cc-btn--primary"
            >
              Add member
            </button>
          </div>

          {inviteNotice && (
            <div className="cc-banner cc-banner--info mt-3 break-all">
              {inviteNotice}
            </div>
          )}

          {(invitesByOrg[expandedOrgId] ?? []).length > 0 && (
            <div className="mt-4">
              <p className="cc-eyebrow">Pending invites</p>
              <div className="mt-1 divide-y divide-[var(--cc-line)]">
                {(invitesByOrg[expandedOrgId] ?? []).map((invite) => (
                  <div key={invite.id} className="flex min-h-[56px] items-center justify-between gap-3 py-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-[var(--cc-slate)]">{invite.email}</p>
                      <p className="text-[13px] text-[var(--cc-ink-soft)]">
                        {invite.role} · invited, awaiting sign-up · expires{' '}
                        {new Date(invite.expiresAt).toLocaleDateString()}
                      </p>
                    </div>
                    <button
                      onClick={() => void handleRevokeInvite(expandedOrgId, invite.id)}
                      disabled={busy}
                      className="cc-btn cc-btn--sm shrink-0"
                    >
                      Revoke
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <p className="cc-eyebrow mt-6">Active members</p>
          <div className="mt-1 divide-y divide-[var(--cc-line)]">
            {(membersByOrg[expandedOrgId] ?? [])
              .filter((member) => member.status === 'active')
              .map((member) => (
                <div key={member.id} className="flex min-h-[56px] items-center justify-between gap-3 py-2.5">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-[var(--cc-slate)]">
                      {member.userName || member.email || member.userId}
                    </p>
                    <p className="truncate text-[13px] text-[var(--cc-ink-soft)]">
                      {member.email} · org role: {member.role}
                      {member.userRole ? ` · account role: ${member.userRole}` : ''}
                    </p>
                  </div>
                  <button
                    onClick={() => void handleRemoveMember(expandedOrgId, member.userId)}
                    disabled={busy}
                    className="cc-btn cc-btn--sm shrink-0"
                  >
                    Remove
                  </button>
                </div>
              ))}
            {(membersByOrg[expandedOrgId] ?? []).filter((m) => m.status === 'active').length ===
              0 && <p className="py-3 text-sm text-[var(--cc-ink-soft)]">No active members yet.</p>}
          </div>
        </div>
      )}
    </div>
  );
}
