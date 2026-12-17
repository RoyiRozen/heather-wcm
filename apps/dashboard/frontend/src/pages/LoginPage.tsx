/**
 * Login Page
 * Simple JWT authentication
 */

import { useEffect, useState } from 'react';
import { api } from '../api';
import TopBar from '../components/TopBar';
import BrandLogo from '../components/BrandLogo';
import TermsOfUseModal from '../components/TermsOfUseModal';
import PasswordInput from '../components/PasswordInput';
import { checkPasswordRules } from '../lib/password-rules';
import { BrandWaves } from '../components/command-center/primitives';
import { getPrimaryApiBaseUrl } from '../lib/runtimeTargets';

// Get API base URL for auth endpoints (works on both dev and production)
const getAuthApiBase = (): string => (typeof window === 'undefined' ? '' : getPrimaryApiBaseUrl());

// Professional role options for registration
const PROFESSIONAL_ROLES = [
  { value: 'physician', label: 'Physician' },
  { value: 'resident', label: 'Resident' },
  { value: 'care_manager', label: 'Care Manager' },
  // Technical Team unlocks developer tools, so an administrator assigns it
  // (security review 2026-11-16); it is not self-selectable.
  { value: 'other', label: 'Other' },
] as const;

type ProfessionalRole = typeof PROFESSIONAL_ROLES[number]['value'];

const isProfessionalRole = (value: string): value is ProfessionalRole =>
  PROFESSIONAL_ROLES.some((role) => role.value === value);

// One look for every control on the sign-in card (this page renders outside the
// zoomed shell, so these are true on-screen pixels): 44px fields + button,
// 13/600 labels, slate primary that matches the TopBar.
const LABEL_CLASS = 'block text-[13px] font-semibold text-slate-700';
const FIELD_CLASS =
  'h-11 w-full rounded-xl border border-slate-200 bg-white px-4 text-sm text-slate-800 transition placeholder:text-slate-400 focus:border-[#4E7BA6] focus:outline-none focus:ring-2 focus:ring-[#A7CFF2]/50';
const PRIMARY_BUTTON_CLASS =
  'flex h-11 w-full items-center justify-center rounded-xl bg-[#1f2b37] px-4 text-sm font-semibold text-white shadow-[var(--shadow-sm)] transition hover:bg-[#2a3a4a] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A7CFF2] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-[#1f2b37]';
const ERROR_CLASS = 'rounded-xl border border-[#F3C9BF] bg-[#FBE7E0] px-4 py-3 text-sm text-[#9C3A28]';
const LINK_CLASS =
  'font-semibold text-[#4E7BA6] underline decoration-1 underline-offset-4 transition hover:text-[#3F6589]';
const REQUIRED_MARK_CLASS = 'text-[#D2553F]';

/**
 * Pilot department, asked only of Weill Cornell staff.
 *
 * WCM runs two separate pilots out of the same dashboard — the ED study and the
 * Community Tele-Paramedicine Program — and they must not see each other's protocols. The
 * department decides which protocols a user can enroll patients onto, enforced
 * server-side on both the create and assign routes.
 *
 * Only WCM is asked: no other organization runs both lanes, so the question
 * would be meaningless (and the answer misleading) anywhere else.
 */
const DEPARTMENTS = [
  {
    value: 'ed',
    label: 'Emergency Department',
    hint: 'ED discharge pilot: teach-back and 7-day follow-up',
  },
  {
    value: 'ctp',
    label: 'Community Tele-Paramedicine Program',
    hint: 'Heart-failure post-discharge cascade',
  },
] as const;

type Department = typeof DEPARTMENTS[number]['value'];

const isDepartment = (value: string): value is Department =>
  DEPARTMENTS.some((dept) => dept.value === value);

/** The only org that runs more than one pilot lane, so the only one we ask. */
const DEPARTMENT_ORG_SLUG = 'wcm';

/** Nov 6, 2026: the CTP/ED question is hidden; the department is always 'ed'. */
const SHOW_DEPARTMENT_CHOICE = false;

// Org onboarding: the selectable orgs come from GET /api/auth/organizations;
// this fallback keeps the selector working if that call fails (logos are
// served from this app's own public/brand/orgs directory either way).
interface SelectableOrganization {
  slug: string;
  name: string;
  brandName?: string;
  logoUrl: string | null;
}

const FALLBACK_ORGS: SelectableOrganization[] = [
  { slug: 'wcm', name: 'Weill Cornell Medicine', logoUrl: '/brand/orgs/wcm.png' },
];

function OrganizationSelector({
  orgs,
  value,
  onChange,
}: {
  orgs: SelectableOrganization[];
  value: string;
  onChange: (slug: string) => void;
}) {
  return (
    <div className="space-y-2">
      <span className={LABEL_CLASS}>
        Your organization <span className={REQUIRED_MARK_CLASS}>*</span>
      </span>
      <div className="grid grid-cols-2 gap-3" role="radiogroup" aria-label="Your organization">
        {orgs.map((org) => {
          const selected = value === org.slug;
          const displayName = org.brandName ?? org.name;
          return (
            <button
              key={org.slug}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onChange(org.slug)}
              className={`flex flex-col items-center justify-center gap-2 rounded-xl border bg-white px-3 py-4 transition ${
                selected
                  ? 'border-[#4E7BA6] bg-[#F3F8FD] ring-2 ring-[#A7CFF2]/60'
                  : 'border-slate-200 hover:border-[#A7CFF2] hover:bg-[#F8FBFE]'
              }`}
            >
              {org.logoUrl ? (
                <img src={org.logoUrl} alt="" className="h-10 w-full object-contain" />
              ) : (
                <span className="flex h-10 items-center text-lg font-semibold text-slate-500">
                  {displayName.charAt(0)}
                </span>
              )}
              <span
                className={`text-center text-[13px] font-medium leading-tight ${
                  selected ? 'text-[#3F6589]' : 'text-slate-700'
                }`}
              >
                {displayName}
              </span>
            </button>
          );
        })}
      </div>
      <p className="text-xs leading-snug text-slate-600">
        You&apos;ll only see patients that belong to the organization you select.
      </p>
    </div>
  );
}

/**
 * Department picker — rendered only when the selected organization is WCM.
 *
 * Two wide rows rather than the org selector's logo grid: these are text
 * choices with an explanatory line, and the pilot they name is not obvious from
 * a two-word label alone.
 */
function DepartmentSelector({
  value,
  onChange,
}: {
  value: string;
  onChange: (department: string) => void;
}) {
  return (
    <div className="space-y-2">
      <span className={LABEL_CLASS}>
        Your department <span className={REQUIRED_MARK_CLASS}>*</span>
      </span>
      <div className="space-y-2" role="radiogroup" aria-label="Your department">
        {DEPARTMENTS.map((dept) => {
          const selected = value === dept.value;
          return (
            <button
              key={dept.value}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onChange(dept.value)}
              className={`flex w-full items-start gap-3 rounded-xl border bg-white px-4 py-3 text-left transition ${
                selected
                  ? 'border-[#4E7BA6] bg-[#F3F8FD] ring-2 ring-[#A7CFF2]/60'
                  : 'border-slate-200 hover:border-[#A7CFF2] hover:bg-[#F8FBFE]'
              }`}
            >
              <span
                className={`mt-0.5 flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-full border ${
                  selected ? 'border-[#4E7BA6] bg-[#4E7BA6]' : 'border-slate-300 bg-white'
                }`}
              >
                {selected && (
                  <svg width="9" height="9" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path
                      d="M20 6L9 17l-5-5"
                      stroke="white"
                      strokeWidth="3.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                )}
              </span>
              <span className="min-w-0">
                <span
                  className={`block text-sm font-semibold ${
                    selected ? 'text-[#3F6589]' : 'text-slate-800'
                  }`}
                >
                  {dept.label}
                </span>
                <span className="mt-0.5 block text-xs leading-snug text-slate-600">{dept.hint}</span>
              </span>
            </button>
          );
        })}
      </div>
      <p className="text-xs leading-snug text-slate-600">
        This decides which care protocols you can enroll patients onto.
      </p>
    </div>
  );
}

interface LoginPageProps {
  onLogin: (token: string, user: {
    id: string;
    email: string;
    name: string;
    role: string;
    professionalRole?: string;
    professionalRoleOther?: string | null;
    termsAccepted?: boolean;
  }) => void;
}

type AuthResponse = {
  token: string;
  requiresProfileCompletion?: boolean;
  user: LoginPageProps['onLogin'] extends (token: string, user: infer U) => void
    ? U & { department?: string }
    : never;
  profileCompletionNeeds?: {
    termsConsent: boolean;
    professionalRole: boolean;
    organization?: boolean;
    department?: boolean;
  };
};

export default function LoginPage({ onLogin }: LoginPageProps) {
  const [rawEmail, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [isRegistering, setIsRegistering] = useState(false);
  const [name, setName] = useState('');
  const [professionalRole, setProfessionalRole] = useState<ProfessionalRole>('care_manager');
  const [professionalRoleOther, setProfessionalRoleOther] = useState('');
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [showTermsModal, setShowTermsModal] = useState(false);

  // Org onboarding: signup requires choosing the organization you belong to
  const [selectableOrgs, setSelectableOrgs] = useState<SelectableOrganization[]>(FALLBACK_ORGS);
  const [organizationSlug, setOrganizationSlug] = useState('');
  // Empty rather than defaulted: the department decides which patients this
  // user can enroll, so it must be a stated choice, never an inherited one.
  // Nov 6, 2026: the department is no longer asked; every new Weill Cornell
  // user joins the Emergency Department lane (the CTP lane is kept, just not
  // offered here).
  const [department, setDepartment] = useState<Department | ''>('ed');

  // Security review 2026-11-16: sign-up is invite-only. The invitation email
  // links to /login?invite=<token>&email=<address>, and the token goes with
  // the sign-up request.
  const [inviteToken] = useState(() => {
    try {
      return new URLSearchParams(window.location.search).get('invite')?.trim() ?? '';
    } catch {
      return '';
    }
  });

  // Profile completion state for existing users
  const [showProfileCompletion, setShowProfileCompletion] = useState(false);
  const [pendingToken, setPendingToken] = useState<string | null>(null);
  const [profileCompletionNeeds, setProfileCompletionNeeds] = useState<{
    termsConsent: boolean;
    professionalRole: boolean;
    organization?: boolean;
    /** WCM member who has never chosen a pilot department. */
    department?: boolean;
  } | null>(null);

  useEffect(() => {
    fetch(`${getAuthApiBase()}/api/auth/organizations`)
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (Array.isArray(data?.organizations) && data.organizations.length > 0) {
          setSelectableOrgs(data.organizations);
        }
      })
      .catch(() => {
        // fall back to the static list
      });
  }, []);

  useEffect(() => {
    if (!inviteToken) return;
    setIsRegistering(true);
    try {
      const invitedEmail = new URLSearchParams(window.location.search).get('email');
      if (invitedEmail) setEmail(invitedEmail);
    } catch {
      // no prefill
    }
  }, [inviteToken]);

  // Shared post-auth handling: either enter the app or route into the
  // profile-completion gate (terms / role / organization).
  const completeLogin = (data: AuthResponse) => {
    if (data.requiresProfileCompletion) {
      setPendingToken(data.token);
      setProfileCompletionNeeds(data.profileCompletionNeeds ?? null);
      setShowProfileCompletion(true);

      // Pre-fill anything already set
      if (data.user.professionalRole && isProfessionalRole(data.user.professionalRole)) {
        setProfessionalRole(data.user.professionalRole);
      }
      if (data.user.department && isDepartment(data.user.department)) {
        setDepartment(data.user.department);
      }
      if (data.user.termsAccepted) {
        setTermsAccepted(true);
      }
    } else {
      localStorage.setItem('authToken', data.token);
      localStorage.setItem('user', JSON.stringify(data.user));

      // Update API client
      api.setToken(data.token);

      // Notify parent
      onLogin(data.token, data.user);
    }
  };

  const showSignupBranding = isRegistering && !showProfileCompletion;
  const authLogoVariant = showSignupBranding ? 'stacked' : 'horizontal';
  const authLogoFrameClassName = showSignupBranding
    ? 'rounded-[28px] border border-[#E7DFDA] bg-[#FFF8F4] px-5 py-4 shadow-[var(--shadow-sm)]'
    : 'rounded-2xl border border-[#2e3c4b] bg-[#1f2b37] px-4 py-3 shadow-[var(--shadow-md)]';
  const authLogoClassName = showSignupBranding ? 'h-14 w-auto max-w-[260px]' : 'h-8 w-auto';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (isRegistering && !inviteToken) {
      setError('Sign-up is by invitation. Use the link in your MedComm invitation email.');
      return;
    }

    if (isRegistering && !organizationSlug) {
      setError('Select your organization to continue');
      return;
    }

    // WCM runs two pilots out of one dashboard; the department decides which
    // protocols this user can enroll patients onto, so it cannot be skipped.
    if (isRegistering && organizationSlug === DEPARTMENT_ORG_SLUG && !department) {
      setError('Select your department to continue');
      return;
    }

    setLoading(true);

    try {
      const apiBase = getAuthApiBase();
      const endpoint = isRegistering ? `${apiBase}/api/auth/register` : `${apiBase}/api/auth/login`;
      // Block 1.5 (CTP #3): a trailing space in the email field is never
      // intended. The password is sent exactly as typed — if whitespace is the
      // problem, the API says so rather than silently trimming.
      const email = rawEmail.trim();
      const body = isRegistering
        ? {
          email,
          password,
          name,
          professionalRole,
          professionalRoleOther: professionalRole === 'other' ? professionalRoleOther : null,
          termsAccepted,
          organizationSlug,
          // Only meaningful for the org that runs both lanes; omitted elsewhere
          // so a non-WCM signup never carries a stale value.
          department: organizationSlug === DEPARTMENT_ORG_SLUG ? department : undefined,
          inviteToken,
        }
        : { email, password };

      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || (isRegistering ? 'Registration failed' : 'Login failed'));
      }

      // If registering, we need to login after
      if (isRegistering) {
        // Auto-login after registration
        const loginEndpoint = `${apiBase}/api/auth/login`;
        const loginResponse = await fetch(loginEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ email, password }),
        });

        const loginData = await loginResponse.json();
        if (!loginResponse.ok) {
          throw new Error('Registration successful, but login failed. Please try logging in.');
        }

        completeLogin(loginData);
      } else {
        completeLogin(data);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : (isRegistering ? 'Registration failed' : 'Login failed'));
    } finally {
      setLoading(false);
    }
  };

  // Handle profile completion for existing users
  const handleProfileCompletion = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      if (!pendingToken) {
        throw new Error('Session expired. Please log in again.');
      }

      const apiBase = getAuthApiBase();
      const body: {
        termsAccepted?: boolean;
        professionalRole?: ProfessionalRole;
        professionalRoleOther?: string | null;
        organizationSlug?: string;
        department?: string;
      } = {};

      // Only send fields that need to be updated
      if (profileCompletionNeeds?.termsConsent) {
        if (!termsAccepted) {
          throw new Error('You must accept the Terms of Use to continue');
        }
        body.termsAccepted = true;
      }

      if (profileCompletionNeeds?.professionalRole) {
        body.professionalRole = professionalRole;
        body.professionalRoleOther = professionalRole === 'other' ? professionalRoleOther : null;
      }

      if (profileCompletionNeeds?.organization) {
        if (!organizationSlug) {
          throw new Error('Select your organization to continue');
        }
        body.organizationSlug = organizationSlug;

        if (organizationSlug === DEPARTMENT_ORG_SLUG) {
          if (!department) {
            throw new Error('Select your department to continue');
          }
          body.department = department;
        }
      }

      // Existing WCM member being asked only for a department: there is no org
      // question on screen, so the org gate above never runs.
      if (profileCompletionNeeds?.department && !body.department) {
        if (!department) {
          throw new Error('Select your department to continue');
        }
        body.department = department;
      }

      const response = await fetch(`${apiBase}/api/auth/complete-profile`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${pendingToken}`,
        },
        body: JSON.stringify(body),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || 'Failed to complete profile');
      }

      // Profile completed successfully, proceed with login
      localStorage.setItem('authToken', pendingToken);
      localStorage.setItem('user', JSON.stringify(data.user));

      // Update API client
      api.setToken(pendingToken);

      // Notify parent
      onLogin(pendingToken, data.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to complete profile');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="mc-app relative flex min-h-screen flex-col bg-soft-gradient text-slate-700">
      <TopBar hideNav />

      {/* Signature backdrop: the white → Sky → Peach wash (`.bg-soft-gradient`)
          with the Coral → Lavender → Sky wave band under the bar, same as the
          landing, chat and dashboard pages. */}
      <div className="relative flex flex-1 items-center justify-center overflow-hidden px-4 py-16">
        <BrandWaves />
        <div className="relative z-10 w-full max-w-md">
          <div className="rounded-[20px] border border-slate-200/70 bg-white/95 p-8 shadow-[var(--shadow-lg)] backdrop-blur-xl">
            <div className="mb-6 text-center">
              <div className="flex justify-center">
                <div className={authLogoFrameClassName}>
                  <BrandLogo variant={authLogoVariant} className={authLogoClassName} />
                </div>
              </div>
              <h1 className="mt-4 text-xl font-semibold leading-snug text-[#1f2b37]">
                {showProfileCompletion ? (
                  <>
                    Complete Your
                    <span className="text-gradient block">
                      Profile Setup
                    </span>
                  </>
                ) : (
                  <>
                    Log in to chat with your
                    <span className="text-gradient block">
                      AI Care Companion
                    </span>
                  </>
                )}
              </h1>
              {showProfileCompletion && (
                <p className="mt-2 text-sm text-slate-600">
                  Please complete the following to continue
                </p>
              )}
            </div>

            {showProfileCompletion ? (
              /* Profile Completion Form */
              <form className="space-y-4" onSubmit={handleProfileCompletion}>
                {profileCompletionNeeds?.professionalRole && (
                  <>
                    <div className="space-y-2">
                      <label className={LABEL_CLASS} htmlFor="professionalRole">
                        Professional Role <span className={REQUIRED_MARK_CLASS}>*</span>
                      </label>
                      <select
                        id="professionalRole"
                        value={professionalRole}
                        onChange={(e) => setProfessionalRole(e.target.value as ProfessionalRole)}
                        required
                        className={FIELD_CLASS}
                      >
                        {PROFESSIONAL_ROLES.map((role) => (
                          <option key={role.value} value={role.value}>
                            {role.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    {professionalRole === 'other' && (
                      <div className="space-y-2">
                        <label className={LABEL_CLASS} htmlFor="professionalRoleOther">
                          Please specify your role <span className={REQUIRED_MARK_CLASS}>*</span>
                        </label>
                        <input
                          id="professionalRoleOther"
                          type="text"
                          value={professionalRoleOther}
                          onChange={(e) => setProfessionalRoleOther(e.target.value)}
                          required
                          className={FIELD_CLASS}
                          placeholder="e.g., Nurse Practitioner"
                        />
                      </div>
                    )}
                  </>
                )}

                {profileCompletionNeeds?.organization && (
                  <OrganizationSelector
                    orgs={selectableOrgs}
                    value={organizationSlug}
                    onChange={setOrganizationSlug}
                  />
                )}
                {/* Two ways to land here: a brand-new user picking their org
                    (organization + WCM selected), or an existing WCM member who
                    has never chosen a department (department flag, no org
                    question shown at all). */}
                {SHOW_DEPARTMENT_CHOICE &&
                  ((profileCompletionNeeds?.organization && organizationSlug === DEPARTMENT_ORG_SLUG) ||
                    profileCompletionNeeds?.department) && (
                    <DepartmentSelector
                      value={department}
                      onChange={(d) => setDepartment(d as Department)}
                    />
                  )}

                {profileCompletionNeeds?.termsConsent && (
                  <div className="space-y-3">
                    <div className="flex items-start gap-3">
                      <input
                        id="termsAcceptedCompletion"
                        type="checkbox"
                        checked={termsAccepted}
                        onChange={(e) => setTermsAccepted(e.target.checked)}
                        required
                        className="mt-0.5 h-4 w-4 flex-shrink-0 rounded border-slate-300 accent-[#4E7BA6] focus:ring-[#A7CFF2]"
                      />
                      <label htmlFor="termsAcceptedCompletion" className="text-sm text-slate-600">
                        I have read and agree to the{' '}
                        <button
                          type="button"
                          onClick={() => setShowTermsModal(true)}
                          className={LINK_CLASS}
                        >
                          Terms of Use
                        </button>
                        <span className={REQUIRED_MARK_CLASS}> *</span>
                      </label>
                    </div>
                  </div>
                )}

                {error && (
                  <div role="alert" className={ERROR_CLASS}>
                    {error}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loading}
                  className={PRIMARY_BUTTON_CLASS}
                >
                  {loading ? 'Saving...' : 'Continue'}
                </button>
              </form>
            ) : (
              /* Login/Register Form */
              <form className="space-y-4" onSubmit={handleSubmit}>
                {isRegistering && (
                  <>
                    <div className="space-y-2">
                      <label className={LABEL_CLASS} htmlFor="name">
                        Full name
                      </label>
                      <input
                        id="name"
                        type="text"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        required
                        className={FIELD_CLASS}
                        placeholder="Alex Case Manager"
                        autoComplete="name"
                      />
                    </div>

                    <div className="space-y-2">
                      <label className={LABEL_CLASS} htmlFor="professionalRole">
                        Professional Role
                      </label>
                      <select
                        id="professionalRole"
                        value={professionalRole}
                        onChange={(e) => setProfessionalRole(e.target.value as ProfessionalRole)}
                        className={FIELD_CLASS}
                      >
                        {PROFESSIONAL_ROLES.map((role) => (
                          <option key={role.value} value={role.value}>
                            {role.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    {professionalRole === 'other' && (
                      <div className="space-y-2">
                        <label className={LABEL_CLASS} htmlFor="professionalRoleOther">
                          Please specify your role
                        </label>
                        <input
                          id="professionalRoleOther"
                          type="text"
                          value={professionalRoleOther}
                          onChange={(e) => setProfessionalRoleOther(e.target.value)}
                          required
                          className={FIELD_CLASS}
                          placeholder="e.g., Nurse Practitioner"
                          autoComplete="off"
                        />
                      </div>
                    )}

                    <OrganizationSelector
                      orgs={selectableOrgs}
                      value={organizationSlug}
                      onChange={setOrganizationSlug}
                    />
                    {SHOW_DEPARTMENT_CHOICE && organizationSlug === DEPARTMENT_ORG_SLUG && (
                      <DepartmentSelector
                        value={department}
                        onChange={(d) => setDepartment(d as Department)}
                      />
                    )}
                  </>
                )}

                <div className="space-y-2">
                  <label className={LABEL_CLASS} htmlFor="email">
                    Email or username
                  </label>
                  <input
                    id="email"
                    type="text"
                    value={rawEmail}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                    className={FIELD_CLASS}
                    placeholder="case.manager@medcomm.test"
                    autoComplete="username"
                  />
                </div>

                <div className="space-y-2">
                  <label className={LABEL_CLASS} htmlFor="password">
                    Password
                  </label>
                  <PasswordInput
                    id="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    className={FIELD_CLASS}
                    placeholder={isRegistering ? 'At least 12 characters' : 'Your password'}
                    autoComplete={isRegistering ? 'new-password' : 'current-password'}
                    aria-describedby={isRegistering ? 'password-rules' : undefined}
                  />
                  {/* Nov 6, 2026: the rules the server checks, ticked as they are met. */}
                  {isRegistering && (
                    <ul id="password-rules" className="space-y-1 pt-1" aria-label="Password rules">
                      {checkPasswordRules(password, rawEmail, organizationSlug ? [organizationSlug] : []).map((rule) => (
                        <li
                          key={rule.key}
                          className="flex items-start gap-2 text-[13px] leading-snug"
                          style={{ color: rule.met ? '#4E8C73' : '#64748b' }}
                        >
                          <span aria-hidden="true" className="w-3 flex-shrink-0 text-center font-semibold">
                            {rule.met ? '✓' : '•'}
                          </span>
                          <span>
                            {rule.label}
                            <span className="sr-only">{rule.met ? ' (met)' : ' (not met yet)'}</span>
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {isRegistering && (
                  <div className="space-y-3">
                    <div className="flex items-start gap-3">
                      <input
                        id="termsAccepted"
                        type="checkbox"
                        checked={termsAccepted}
                        onChange={(e) => setTermsAccepted(e.target.checked)}
                        required
                        className="mt-0.5 h-4 w-4 flex-shrink-0 rounded border-slate-300 accent-[#4E7BA6] focus:ring-[#A7CFF2]"
                      />
                      <label htmlFor="termsAccepted" className="text-sm text-slate-600">
                        I have read and agree to the{' '}
                        <button
                          type="button"
                          onClick={() => setShowTermsModal(true)}
                          className={LINK_CLASS}
                        >
                          Terms of Use
                        </button>
                        <span className={REQUIRED_MARK_CLASS}> *</span>
                      </label>
                    </div>
                  </div>
                )}

                {error && (
                  <div role="alert" className={ERROR_CLASS}>
                    {error}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loading}
                  className={PRIMARY_BUTTON_CLASS}
                >
                  {loading
                    ? (isRegistering ? 'Creating account…' : 'Signing in…')
                    : (isRegistering ? 'Create account' : 'Sign in')}
                </button>
              </form>
            )}

            {!showProfileCompletion && (
              <div className="mt-6 text-center text-sm text-slate-600">
                <button
                  type="button"
                  onClick={() => {
                    setIsRegistering(!isRegistering);
                    setError('');
                  }}
                  className={LINK_CLASS}
                >
                  {isRegistering
                    ? 'Already have an account? Sign in'
                    : "Don't have an account? Create one"}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Terms of Use Modal */}
      {showTermsModal && <TermsOfUseModal onClose={() => setShowTermsModal(false)} />}
    </div>
  );
}
