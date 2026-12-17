/**
 * Organization email invites (doc 12 follow-up).
 *
 * Admin adds an email with no MedComm account → invite row + sign-up email
 * (Resend, same client as demo requests). When that email registers or next
 * logs in, pending invites become active organization_members rows.
 *
 * Email delivery is best-effort: when RESEND_API_KEY / EMAIL_FROM are not
 * configured (local dev), the invite is still created and the API returns the
 * sign-up link so the admin can share it manually.
 */

import { createEmailClient } from '../../../../packages/transport/src/email-client';
import { organizationInviteRepository } from '../../../../packages/storage/src/repositories/organization-invite-repository';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import type { Organization, OrganizationInvite } from '../../../../packages/storage/src/schema';
import { createLogger } from '../../../../packages/common/src/logger';

const logger = createLogger('org-invites');

/** Where the sign-up page lives. DASHBOARD_URL > BASE_URL > production default. */
function dashboardBaseUrl(): string {
  const base = process.env.DASHBOARD_URL || process.env.BASE_URL || 'https://medcomm.tech';
  return base.replace(/\/+$/, '');
}

export function buildInviteUrl(invite: OrganizationInvite): string {
  const params = new URLSearchParams({ invite: invite.token, email: invite.email });
  return `${dashboardBaseUrl()}/login?${params.toString()}`;
}

function inviteEmailHtml(orgName: string, inviteUrl: string): string {
  return `
  <div style="font-family: Poppins, Arial, sans-serif; max-width: 520px; margin: 0 auto; color: #111111;">
    <h2 style="font-weight: 650;">You've been invited to MedComm</h2>
    <p>You've been added to the care team of <strong>${orgName}</strong> on MedComm — the AI care companion platform for post-discharge follow-up.</p>
    <p>Complete your sign-up with this email address to get access to your organization's dashboard:</p>
    <p style="margin: 28px 0;">
      <a href="${inviteUrl}"
         style="background: #4E7BA6; color: #ffffff; text-decoration: none; padding: 12px 22px; border-radius: 9999px; font-weight: 600;">
        Complete sign-up
      </a>
    </p>
    <p style="color: #4b5563; font-size: 13px;">This invite expires in 14 days. If the button doesn't work, copy this link:<br/>
      <a href="${inviteUrl}" style="color: #4E7BA6;">${inviteUrl}</a>
    </p>
    <p style="color: #4b5563; font-size: 13px;">If you weren't expecting this, you can ignore this email.</p>
  </div>`;
}

export interface InviteResult {
  invite: OrganizationInvite;
  inviteUrl: string;
  emailSent: boolean;
  emailError?: string;
}

export async function sendOrganizationInvite(opts: {
  organization: Organization;
  email: string;
  role: string;
  invitedByUserId?: string | null;
}): Promise<InviteResult> {
  const invite = await organizationInviteRepository.createOrRefresh({
    organizationId: opts.organization.id,
    email: opts.email,
    role: opts.role,
    invitedByUserId: opts.invitedByUserId ?? null,
  });
  const inviteUrl = buildInviteUrl(invite);
  const orgName = opts.organization.brandName || opts.organization.name;

  try {
    const emailClient = createEmailClient();
    await emailClient.sendEmail({
      to: invite.email,
      subject: `You're invited to join ${orgName} on MedComm`,
      text: `You've been added to the care team of ${orgName} on MedComm. Complete your sign-up with this email address: ${inviteUrl} (expires in 14 days).`,
      html: inviteEmailHtml(orgName, inviteUrl),
    });
    logger.info('Organization invite email sent', {
      organizationId: opts.organization.id,
      inviteId: invite.id,
    });
    return { invite, inviteUrl, emailSent: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Failed to send organization invite email (invite still created)', error, {
      organizationId: opts.organization.id,
      inviteId: invite.id,
    });
    return { invite, inviteUrl, emailSent: false, emailError: message };
  }
}

/**
 * Claim pending invites for a user (called at register + login). Best-effort:
 * never throws — a claim failure must not block auth.
 */
export async function claimPendingInvitesForUser(user: {
  id: string;
  email: string;
}): Promise<number> {
  try {
    const invites = await organizationInviteRepository.findClaimableByEmail(user.email);
    let claimed = 0;
    for (const invite of invites) {
      await organizationRepository.upsertMember({
        organizationId: invite.organizationId,
        userId: user.id,
        role: invite.role,
        invitedByUserId: invite.invitedByUserId,
      });
      await organizationInviteRepository.markAccepted(invite.id, user.id);
      claimed++;
      logger.info('Organization invite claimed', {
        inviteId: invite.id,
        organizationId: invite.organizationId,
        userId: user.id,
      });
    }
    return claimed;
  } catch (error) {
    logger.error('Failed to claim organization invites (non-blocking)', error, {
      userId: user.id,
    });
    return 0;
  }
}
