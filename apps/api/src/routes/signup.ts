/**
 * B2C Self-Serve Signup Routes (P1) — Individual & Family plan.
 * Mounted at /api/signup. Every route no-ops with 503 unless FEATURE_B2C_SIGNUP.
 *
 * Funnel (frontend steps map 1:1):
 *   1. POST /account            — create account + individual org + ToS/privacy consents → JWT
 *   2. POST /discharge-preview  — parse uploaded discharge instructions (org-scoped; no patient matching)
 *   3. POST /patient            — patient details + phone + REQUIRED TCPA consent → patient row
 *   4. POST /seats              — up to 4 family/caregiver contacts → escalation_targets
 *   5. POST /checkout           — Stripe Checkout session (7-day trial) → redirect URL
 *      GET  /status             — funnel resume + post-checkout polling
 *
 * Design notes:
 * - Accounts get role 'caregiver' ('patient' when enrolling themselves). These
 *   roles are blocked from clinician APIs by requireClinicalStaff.
 * - Seats v1 = SMS loop (alerts + summaries via escalation_targets). Full
 *   caregiver portal accounts land in P2.
 * - US-only: phone numbers are normalized as US numbers (launch decision, July 4).
 * - Auto-enroll into the Individual Navigator protocol fires on subscription
 *   activation (billing webhook), not here.
 * - No PHI goes to Stripe: client_reference_id = organizationId only.
 */

import express from 'express';
import type { Request, Response } from 'express';
import multer from 'multer';
import { createLogger } from '../../../../packages/common/src/logger';
import { normalizePatientPhoneNumber } from '../../../../packages/common/src/phone';
import { hashPassword, generateToken } from '../../../../packages/common/src/auth';
import { PLAN_ENTITLEMENTS } from '../../../../packages/common/src/plans';
import { userRepository } from '../../../../packages/storage/src/repositories/user-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import { subscriptionRepository } from '../../../../packages/storage/src/repositories/subscription-repository';
import { consentRepository } from '../../../../packages/storage/src/repositories/consent-repository';
import { escalationTargetRepository } from '../../../../packages/storage/src/repositories/escalation-target-repository';
import { earlyAccessLeadRepository } from '../../../../packages/storage/src/repositories/early-access-lead-repository';
import { requireAuth } from '../middleware/auth';
import { publicLeadRateLimit } from '../middleware/rate-limit';
import { isFeatureEnabled } from '../lib/feature-flags';
import { createCheckoutSession, isStripeConfigured } from '../lib/stripe-client';
import { parseDischargeSummaryWithSuggestions } from '../lib/discharge-parser';
import { sendWelcomeSMS } from '../lib/welcome-sms';

const logger = createLogger('signup-api');
const router = express.Router();
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 8 * 1024 * 1024 },
});

const CONSENT_VERSION = 'v1-2026-07-04';
const MAX_FAMILY_SEATS = PLAN_ENTITLEMENTS.individual_monthly.seatLimit - 1; // patient occupies one seat
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * POST /api/signup/early-access — PUBLIC, works even while the funnel flag is
 * off. Captures a founding-family lead (name, email, REQUIRED phone, texts
 * consent) into the DB and fires the welcome SMS immediately. No dependency on
 * email config (the old /api/demo-request path 503'd without it — that was the
 * "Something went wrong" bug on self-enroll).
 */
router.post('/early-access', publicLeadRateLimit, async (req: Request, res: Response) => {
    try {
        const { name, email, phone, textsConsent } = req.body ?? {};

        if (!name || !email || !phone) {
            res.status(400).json({ error: 'Name, email, and phone number are required' });
            return;
        }
        if (!EMAIL_REGEX.test(String(email).trim().toLowerCase())) {
            res.status(400).json({ error: 'Please enter a valid email address' });
            return;
        }
        if (!textsConsent) {
            res.status(400).json({ error: 'Please agree to receive texts from Heather so she can welcome you' });
            return;
        }
        const phoneResult = normalizePatientPhoneNumber(String(phone));
        if (!phoneResult.ok) {
            res.status(400).json({ error: 'Please enter a valid US phone number' });
            return;
        }

        const normalizedEmail = String(email).trim().toLowerCase();
        const existing = await earlyAccessLeadRepository.findByEmailOrPhone(
            normalizedEmail,
            phoneResult.e164
        );
        if (existing) {
            // Already on the list — don't send a duplicate welcome SMS.
            res.status(200).json({ status: 'already_registered' });
            return;
        }

        const lead = await earlyAccessLeadRepository.create({
            name: String(name).trim().slice(0, 120),
            email: normalizedEmail,
            phone: phoneResult.e164,
            ipAddress: clientIp(req),
            source: 'signup_web',
        });

        const smsStatus = await sendWelcomeSMS({
            to: phoneResult.e164,
            firstName: String(name).trim(),
            kind: 'early_access',
        });
        await earlyAccessLeadRepository.setWelcomeSmsStatus(lead.id, smsStatus);

        logger.info('Founding-family lead captured', { leadId: lead.id, smsStatus });
        res.status(201).json({ status: 'registered', smsSent: smsStatus === 'sent' });
    } catch (error) {
        logger.error('Early-access signup failed', error);
        res.status(500).json({ error: 'Could not save your signup. Please try again.' });
    }
});

// Feature gate for the rest of the router (the full funnel).
router.use((_req: Request, res: Response, next) => {
    if (!isFeatureEnabled('FEATURE_B2C_SIGNUP')) {
        res.status(503).json({ error: 'Self-serve enrollment is not open yet' });
        return;
    }
    next();
});

function clientIp(req: Request): string {
    return (req.ip || '').slice(0, 64);
}

/** The requester's individual org (created at the /account step). */
async function findIndividualOrgId(userId: string): Promise<string | null> {
    const memberships = await organizationRepository.listOrganizationsForUser(userId);
    return memberships.find((m) => m.status === 'active')?.organizationId ?? null;
}

/** The single patient of an individual org (patientLimit = 1). */
async function findOrgPatient(organizationId: string) {
    return patientRepository.findByOrganizationId(organizationId);
}

/**
 * POST /api/signup/account
 * { name, email, password, termsAccepted, privacyAccepted }
 * Creates user (role 'caregiver'), individual org, owner membership, consents.
 * Returns a JWT so the funnel continues authenticated.
 */
router.post('/account', async (req: Request, res: Response) => {
    try {
        const { name, email, password, termsAccepted, privacyAccepted } = req.body ?? {};

        if (!name || !email || !password) {
            res.status(400).json({ error: 'Name, email, and password are required' });
            return;
        }
        if (!EMAIL_REGEX.test(String(email).trim().toLowerCase())) {
            res.status(400).json({ error: 'Please enter a valid email address' });
            return;
        }
        if (String(password).length < 8) {
            res.status(400).json({ error: 'Password must be at least 8 characters' });
            return;
        }
        if (!termsAccepted || !privacyAccepted) {
            res.status(400).json({
                error: 'You must accept the Terms of Use and Privacy Policy to create an account',
            });
            return;
        }

        const normalizedEmail = String(email).trim().toLowerCase();
        const existing = await userRepository.findByEmail(normalizedEmail);
        if (existing) {
            res.status(400).json({ error: 'An account with this email already exists' });
            return;
        }

        const passwordHash = await hashPassword(password);
        const now = new Date();
        const user = await userRepository.create({
            email: normalizedEmail,
            passwordHash,
            name: String(name).trim(),
            role: 'caregiver', // upgraded to 'patient' at the patient step when enrolling self
            termsAccepted: true,
            termsAcceptedAt: now,
        });

        const organization = await organizationRepository.create({
            type: 'individual',
            name: `${String(name).trim()} — Family`,
        });
        await organizationRepository.addMember({
            organizationId: organization.id,
            userId: user.id,
            role: 'owner',
        });

        const ip = clientIp(req);
        await consentRepository.record({ userId: user.id, type: 'tos', version: CONSENT_VERSION, ipAddress: ip, source: 'signup_web' });
        await consentRepository.record({ userId: user.id, type: 'privacy', version: CONSENT_VERSION, ipAddress: ip, source: 'signup_web' });

        const token = generateToken({ userId: user.id, email: user.email, role: 'caregiver' });

        logger.info('B2C account created', { userId: user.id, organizationId: organization.id });
        res.status(201).json({
            token,
            user: { id: user.id, email: user.email, name: user.name, role: 'caregiver' },
            organizationId: organization.id,
        });
    } catch (error) {
        logger.error('B2C account creation failed', error);
        res.status(500).json({ error: 'Could not create your account. Please try again.' });
    }
});

/**
 * GET /api/signup/availability — public probe for the frontend: the flag
 * middleware above 503s when self-serve enrollment is closed, so reaching
 * this handler means it's open. The /signup page uses this to decide between
 * the real funnel and the early-access capture form.
 */
router.get('/availability', (_req: Request, res: Response) => {
    res.json({ open: true });
});

// Everything below requires the JWT issued at /account.
router.use(requireAuth);

/**
 * POST /api/signup/discharge-preview
 * multipart file — parses discharge instructions into structured suggestions.
 * Unlike the clinician endpoint, this NEVER matches against existing patients
 * (that would leak other tenants' data) — it only parses the uploaded file.
 */
router.post(
    '/discharge-preview',
    upload.single('file'),
    async (req: Request & { file?: Express.Multer.File }, res: Response) => {
        try {
            const file = req.file;
            if (!file) {
                res.status(400).json({ error: 'A discharge instructions file is required' });
                return;
            }
            const { parsed, suggestions } = await parseDischargeSummaryWithSuggestions(file);
            res.json({ success: true, parsed, suggestions });
        } catch (error) {
            logger.error('B2C discharge preview failed', error);
            res.status(500).json({ error: 'We could not read that file. You can also paste the instructions as text.' });
        }
    }
);

/**
 * POST /api/signup/patient
 * { firstName, lastName, phone, language?, relationship ('self'|'family'),
 *   dischargeDate?, caseContext?, tcpaAccepted (REQUIRED) }
 * Creates the patient under the caller's org and records TCPA consent.
 */
router.post('/patient', async (req: Request, res: Response) => {
    try {
        const {
            firstName,
            lastName,
            phone,
            language,
            relationship,
            dischargeDate,
            caseContext,
            tcpaAccepted,
        } = req.body ?? {};

        if (!firstName || !lastName || !phone) {
            res.status(400).json({ error: 'First name, last name, and phone number are required' });
            return;
        }
        if (!tcpaAccepted) {
            // TCPA express consent is the legal basis for Heather's calls/texts. Hard gate.
            res.status(400).json({
                error: 'Consent to receive automated calls and texts is required for Heather to check in',
            });
            return;
        }

        const phoneResult = normalizePatientPhoneNumber(String(phone));
        if (!phoneResult.ok) {
            res.status(400).json({ error: 'Please enter a valid US phone number' });
            return;
        }
        const normalizedPhone = phoneResult.e164;

        const organizationId = await findIndividualOrgId(req.user!.id);
        if (!organizationId) {
            res.status(400).json({ error: 'No enrollment in progress — please start over' });
            return;
        }

        const patientCount = await patientRepository.countByOrganizationId(organizationId);
        if (patientCount >= PLAN_ENTITLEMENTS.individual_monthly.patientLimit) {
            res.status(400).json({ error: 'The Individual & Family plan covers one patient' });
            return;
        }

        // DB language enum is en|es today; other requested languages ride along in
        // caseContext until the localization pass (P2) widens the enum.
        const requestedLanguage = typeof language === 'string' ? language.toLowerCase() : 'en';
        const dbLanguage: 'en' | 'es' = requestedLanguage === 'es' ? 'es' : 'en';

        const contextPayload: Record<string, unknown> = {
            source: 'b2c_signup',
            enrolledBy: relationship === 'self' ? 'self' : 'family_caregiver',
            requestedLanguage,
        };
        if (caseContext && typeof caseContext === 'object') {
            contextPayload.discharge = caseContext;
        } else if (typeof caseContext === 'string' && caseContext.trim()) {
            contextPayload.dischargeText = caseContext.trim().slice(0, 20_000);
        }

        const patient = await patientRepository.create({
            firstName: String(firstName).trim(),
            lastName: String(lastName).trim(),
            phone: normalizedPhone,
            language: dbLanguage,
            organizationId,
            caseContext: JSON.stringify(contextPayload),
            dischargeDate: dischargeDate ? new Date(dischargeDate) : undefined,
        });

        await consentRepository.record({
            userId: req.user!.id,
            patientId: patient.id,
            type: 'tcpa_voice_sms',
            version: CONSENT_VERSION,
            ipAddress: clientIp(req),
            source: 'signup_web',
            metadata: { relationship: relationship === 'self' ? 'self' : 'family_caregiver' },
        });

        if (relationship === 'self') {
            await userRepository.updateRole(req.user!.id, 'patient');
        }

        // Engaging welcome text the moment they're signed up (TCPA consent was
        // just recorded above). Best-effort — never fails the enrollment.
        const welcomeSms = await sendWelcomeSMS({
            to: normalizedPhone,
            firstName: String(firstName).trim(),
            language: dbLanguage,
            kind: 'enrolled',
            patientId: patient.id,
            organizationId,
        });

        logger.info('B2C patient enrolled (pending activation)', {
            patientId: patient.id,
            organizationId,
            welcomeSms,
        });
        res.status(201).json({
            patient: { id: patient.id, firstName: patient.firstName, phone: patient.phone },
            welcomeSms,
        });
    } catch (error) {
        logger.error('B2C patient creation failed', error);
        res.status(500).json({ error: 'Could not save patient details. Please try again.' });
    }
});

/**
 * POST /api/signup/seats
 * { seats: [{ name, phone, relationship?, minLevel? }] } — up to 4.
 * v1 seats are SMS-loop contacts (alerts + summaries) via escalation_targets.
 */
router.post('/seats', async (req: Request, res: Response) => {
    try {
        const { seats } = req.body ?? {};
        if (!Array.isArray(seats)) {
            res.status(400).json({ error: 'seats must be an array' });
            return;
        }
        if (seats.length > MAX_FAMILY_SEATS) {
            res.status(400).json({ error: `Up to ${MAX_FAMILY_SEATS} family seats are included` });
            return;
        }

        const organizationId = await findIndividualOrgId(req.user!.id);
        const patient = organizationId ? await findOrgPatient(organizationId) : undefined;
        if (!organizationId || !patient) {
            res.status(400).json({ error: 'Add the patient before inviting family seats' });
            return;
        }

        const existing = await escalationTargetRepository.listActiveForPatient(patient.id);
        if (existing.length + seats.length > MAX_FAMILY_SEATS) {
            res.status(400).json({ error: `Up to ${MAX_FAMILY_SEATS} family seats are included` });
            return;
        }

        const created = [];
        for (const [index, seat] of seats.entries()) {
            const name = typeof seat?.name === 'string' ? seat.name.trim() : '';
            const seatPhoneResult = normalizePatientPhoneNumber(String(seat?.phone ?? ''));
            if (!name || !seatPhoneResult.ok) {
                res.status(400).json({ error: 'Each seat needs a name and a valid US phone number' });
                return;
            }
            const seatPhone = seatPhoneResult.e164;
            const minLevel = ['moderate', 'urgent', 'emergency'].includes(seat?.minLevel)
                ? seat.minLevel
                : 'moderate';
            created.push(
                await escalationTargetRepository.create({
                    patientId: patient.id,
                    kind: 'family_seat',
                    name,
                    phone: seatPhone,
                    relationship: typeof seat?.relationship === 'string' ? seat.relationship.slice(0, 60) : null,
                    minLevel,
                    priorityOrder: existing.length + index,
                })
            );
        }

        logger.info('B2C family seats added', { patientId: patient.id, count: created.length });
        res.status(201).json({ seats: created.map((s) => ({ id: s.id, name: s.name, phone: s.phone })) });
    } catch (error) {
        logger.error('B2C seat creation failed', error);
        res.status(500).json({ error: 'Could not add family seats. Please try again.' });
    }
});

/**
 * POST /api/signup/checkout
 * { plan: 'individual_monthly' | 'individual_annual' } → { url }
 * Requires the patient step (incl. TCPA consent) to be complete.
 */
router.post('/checkout', async (req: Request, res: Response) => {
    try {
        if (!isStripeConfigured()) {
            res.status(503).json({ error: 'Billing is not configured yet' });
            return;
        }

        const plan = req.body?.plan === 'individual_annual' ? 'individual_annual' : 'individual_monthly';
        const priceId =
            plan === 'individual_annual'
                ? process.env.STRIPE_PRICE_INDIVIDUAL_ANNUAL
                : process.env.STRIPE_PRICE_INDIVIDUAL_MONTHLY;
        if (!priceId) {
            res.status(503).json({ error: 'Billing is not configured yet' });
            return;
        }

        const organizationId = await findIndividualOrgId(req.user!.id);
        const patient = organizationId ? await findOrgPatient(organizationId) : undefined;
        if (!organizationId || !patient) {
            res.status(400).json({ error: 'Complete the patient step before checkout' });
            return;
        }
        const tcpa = await consentRepository.findActiveForPatient(patient.id, 'tcpa_voice_sms');
        if (!tcpa) {
            res.status(400).json({ error: 'Consent is required before checkout' });
            return;
        }

        const base = process.env.DASHBOARD_BASE_URL || process.env.BASE_URL || 'http://localhost:5173';
        const session = await createCheckoutSession({
            priceId,
            customerEmail: req.user!.email,
            clientReferenceId: organizationId,
            successUrl: `${base}/signup?checkout=success`,
            cancelUrl: `${base}/signup?checkout=cancelled`,
            trialDays: 7,
            metadata: { organizationId, plan },
        });

        logger.info('B2C checkout session created', { organizationId, plan });
        res.json({ url: session.url });
    } catch (error) {
        logger.error('B2C checkout creation failed', error);
        res.status(500).json({ error: 'Could not start checkout. Please try again.' });
    }
});

/**
 * GET /api/signup/status — funnel resume + post-checkout polling.
 */
router.get('/status', async (req: Request, res: Response) => {
    try {
        const organizationId = await findIndividualOrgId(req.user!.id);
        if (!organizationId) {
            res.json({ organization: null });
            return;
        }
        const patient = await findOrgPatient(organizationId);
        const seats = patient ? await escalationTargetRepository.listActiveForPatient(patient.id) : [];
        const subscription = await subscriptionRepository.getByOrganizationId(organizationId);
        res.json({
            organization: { id: organizationId },
            patient: patient ? { id: patient.id, firstName: patient.firstName, phone: patient.phone } : null,
            seats: seats.map((s) => ({ id: s.id, name: s.name })),
            subscription: subscription
                ? { status: subscription.status, plan: subscription.plan, currentPeriodEnd: subscription.currentPeriodEnd }
                : null,
        });
    } catch (error) {
        logger.error('B2C status lookup failed', error);
        res.status(500).json({ error: 'Could not load enrollment status' });
    }
});

export const signupRoutes = router;
