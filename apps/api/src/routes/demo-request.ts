import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { createEmailClient } from '../../../../packages/transport/src/email-client';
import { publicLeadRateLimit } from '../middleware/rate-limit';
import posthog from '../lib/posthog';

const logger = createLogger('demo-request-api');
const router = express.Router();

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface DemoRequestPayload {
  name?: unknown;
  email?: unknown;
  organization?: unknown;
  role?: unknown;
  annualDischarges?: unknown;
  challenge?: unknown;
}

function normalizeRequiredText(value: unknown): string {
  return String(value ?? '').trim();
}

function normalizeOptionalText(value: unknown): string | undefined {
  const normalized = String(value ?? '').trim();
  return normalized || undefined;
}

function normalizeEmail(value: unknown): string {
  const normalized = String(value ?? '').trim().toLowerCase();

  if (!normalized || !EMAIL_REGEX.test(normalized)) {
    throw new Error('Invalid email address');
  }

  return normalized;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildDemoRequestHtml({
  name,
  email,
  organization,
  role,
  annualDischarges,
  challenge,
}: {
  name: string;
  email: string;
  organization: string;
  role: string;
  annualDischarges?: string;
  challenge?: string;
}): string {
  const rows = [
    ['Name', name],
    ['Email', email],
    ['Organization', organization],
    ['Role', role],
    ['Annual HF discharges', annualDischarges ?? 'Not provided'],
    ['Primary challenge', challenge ?? 'Not provided'],
  ]
    .map(
      ([label, value]) => `<tr>
  <td style="padding:12px 16px;border:1px solid #e5e7eb;background:#f8fafc;font-weight:600;color:#0f172a;">${escapeHtml(label)}</td>
  <td style="padding:12px 16px;border:1px solid #e5e7eb;color:#1e293b;">${escapeHtml(value)}</td>
</tr>`
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
  <body style="margin:0;padding:32px;background:#fff7f4;font-family:Arial,sans-serif;">
    <div style="max-width:680px;margin:0 auto;background:#ffffff;border:1px solid #fed7cc;border-radius:20px;overflow:hidden;">
      <div style="padding:24px 28px;background:#f27f68;color:#ffffff;">
        <div style="font-size:12px;letter-spacing:0.18em;text-transform:uppercase;opacity:0.9;">MedComm</div>
        <h1 style="margin:10px 0 0;font-size:24px;line-height:1.3;">New demo request</h1>
      </div>
      <div style="padding:28px;">
        <p style="margin:0 0 18px;color:#475569;line-height:1.6;">
          A new landing page demo request was submitted.
        </p>
        <table style="width:100%;border-collapse:collapse;border-spacing:0;">
          ${rows}
        </table>
      </div>
    </div>
  </body>
</html>`;
}

router.post('/', publicLeadRateLimit, async (req: Request, res: Response) => {
  const payload = (req.body ?? {}) as DemoRequestPayload;

  const name = normalizeRequiredText(payload.name);
  const organization = normalizeRequiredText(payload.organization);
  const role = normalizeRequiredText(payload.role);
  const annualDischarges = normalizeOptionalText(payload.annualDischarges);
  const challenge = normalizeOptionalText(payload.challenge);

  if (!name || !organization || !role) {
    res.status(400).json({
      error: 'Invalid request',
      message: 'name, email, organization, and role are required.',
    });
    return;
  }

  let email: string;
  try {
    email = normalizeEmail(payload.email);
  } catch {
    res.status(400).json({
      error: 'Invalid request',
      message: 'A valid email address is required.',
    });
    return;
  }

  const notificationTargets = String(process.env.DEMO_REQUEST_TO ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM || notificationTargets.length === 0) {
    res.status(503).json({
      error: 'Email delivery is not configured',
      message: 'Configure RESEND_API_KEY, EMAIL_FROM, and DEMO_REQUEST_TO to enable demo request delivery.',
    });
    return;
  }

  try {
    const emailClient = createEmailClient();
    const subject = `New MedComm demo request from ${organization}`;
    const text = [
      'A new landing page demo request was submitted.',
      '',
      `Name: ${name}`,
      `Email: ${email}`,
      `Organization: ${organization}`,
      `Role: ${role}`,
      `Annual HF discharges: ${annualDischarges ?? 'Not provided'}`,
      `Primary challenge: ${challenge ?? 'Not provided'}`,
    ].join('\n');

    await emailClient.sendEmail({
      to: notificationTargets,
      subject,
      text,
      html: buildDemoRequestHtml({
        name,
        email,
        organization,
        role,
        annualDischarges,
        challenge,
      }),
    });

    posthog.capture({
      distinctId: email,
      event: 'demo_request_submitted',
      properties: {
        organization,
        role,
        annual_discharges: annualDischarges,
        has_challenge: !!challenge,
      },
    });

    res.status(200).json({ status: 'sent' });
  } catch (error) {
    logger.error('Failed to send demo request email', error instanceof Error ? error : new Error('Unknown error'), {
      organization,
      email,
    });

    res.status(500).json({
      error: 'Failed to send demo request',
      message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined,
    });
  }
});

export default router;
