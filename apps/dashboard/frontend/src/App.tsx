/**
 * Main App Component with Simple Router
 * Includes role-based access control for admin and user roles
 * Navigation organized into MyPatients and Admin main tabs
 */

import { Suspense, lazy, useEffect, useState, type ReactNode } from 'react';
import TopBar from './components/TopBar';
import SubNavBar, { type MainTab } from './components/SubNavBar';
import { api } from './api';
import { features } from './config/features';
import { canReviewConversations as roleCanReview, isCareManager, isClinicalReviewer, isRouteAllowedForCareManager } from './lib/roleAccess';
import { BrandWaves, Spinner } from './components/command-center/primitives';
import { Toaster } from './components/feed/Toaster';
import { redirectTargetForLegacyJoin } from './lib/join-flow';
import './lib/command-center/tokens.css';

const isWcmRuntime = import.meta.env.MODE === 'wcm';

const PatientEnrollmentPage = lazy(() => import('./pages/PatientEnrollmentPage'));
const DashboardHome = lazy(() => import('./components/dashboard/DashboardHome'));
const LegacyDashboard = lazy(() => import('./Dashboard'));
const PatientDetailPage = lazy(() => import('./pages/PatientDetailPage'));
const EscalationsPage = lazy(() => import('./pages/EscalationsPage'));
const PlaygroundPage = isWcmRuntime ? null : lazy(() => import('./pages/PlaygroundPage'));
const ChatPage = isWcmRuntime ? null : lazy(() => import('./pages/ChatPage'));
const PatientApp = isWcmRuntime ? null : lazy(() => import('./PatientApp'));
const LoginPage = lazy(() => import('./pages/LoginPage'));
const LandingPage = isWcmRuntime ? null : lazy(() => import('./pages/LandingPage'));
const SignupPage = isWcmRuntime ? null : lazy(() => import('./pages/SignupPage'));
const SignupQuickPage = isWcmRuntime ? null : lazy(() => import('./pages/SignupQuickPage'));
const JoinHandoutPage = isWcmRuntime ? null : lazy(() => import('./pages/JoinHandoutPage'));
const TesterPage = isWcmRuntime ? null : lazy(() => import('./pages/TesterPage'));
const EvalsPage = isWcmRuntime ? null : lazy(() => import('./pages/EvalsPage'));
const FeedbackReviewPage = isWcmRuntime ? null : lazy(() => import('./pages/FeedbackReviewPage'));
const ConversationReviewsPage = lazy(() => import('./pages/ConversationReviewsPage'));
const HeatherPromptPage = lazy(() => import('./pages/HeatherPromptPage'));
const ProductFeedbackPage = lazy(() => import('./pages/ProductFeedbackPage'));
const AdminDashboardPage = lazy(() => import('./pages/AdminDashboardPage'));
const StudioPage = lazy(() => import('./pages/StudioPage'));
const LangSmithPage = isWcmRuntime ? null : lazy(() => import('./pages/LangSmithPage'));
const InteractionSummaryPage = lazy(() => import('./pages/InteractionSummaryPage'));
const CallVerificationTester = lazy(() => import('./pages/CallVerificationTester'));
const CommandCenter = lazy(() => import('./components/command-center/CommandCenter'));
const PopulationMonitor = lazy(() => import('./components/command-center/PopulationMonitor'));
const CommandPatientProfile = lazy(() => import('./components/command-center/PatientProfilePage'));
const AlertActionScreen = lazy(() => import('./components/command-center/AlertActionScreen'));
const PilotMetrics = lazy(() => import('./components/command-center/PilotMetrics'));
const HeatherActivityWeekly = lazy(() => import('./components/command-center/HeatherActivityWeekly'));
const BillingSimulation = lazy(() => import('./components/command-center/BillingSimulation'));
const AppointmentFollowUps = lazy(() => import('./components/command-center/AppointmentFollowUps'));
const SdohCodeBank = lazy(() => import('./components/command-center/SdohCodeBank'));
const DischargePhotoReview = lazy(() => import('./components/command-center/DischargePhotoReview'));
const PatientSummaryReview = lazy(() => import('./components/command-center/PatientSummaryReview'));
// ED pilot program (WS-F, D14): Day 7 study wrap-up tasks for the RA.
const StudyWrapUpList = lazy(() => import('./components/command-center/StudyWrapUpList'));
const ResolutionLedger = lazy(() => import('./components/command-center/ResolutionLedger'));
const EpisodeSimulation = lazy(() => import('./components/command-center/EpisodeSimulation'));
const PopulationConductor = lazy(() => import('./components/command-center/PopulationConductor'));
const NavigatorQueue = lazy(() => import('./components/command-center/NavigatorQueue'));
const ContentGaps = lazy(() => import('./components/command-center/ContentGaps'));
const EpisodeClosures = lazy(() => import('./components/command-center/EpisodeClosures'));
const EdTesterGuide = lazy(() => import('./components/command-center/EdTesterGuide'));
const PathwayScoreboard = lazy(() => import('./components/command-center/PathwayScoreboard'));
// Roundstone pre-cert demo (simulated data; the demo runs in the browser from public/demos/roundstone).
const RoundstoneDemoPage = lazy(() => import('./pages/RoundstoneDemoPage'));

// Define which routes belong to which main tab
const ADMIN_ROUTES = ['/admin'];

// Routes that were removed in the Admin cleanup. They now redirect to the
// dashboard so old bookmarks / deep links land somewhere sensible instead of 404.
const REMOVED_ROUTE_REDIRECTS = new Set([
  '/patients',
  '/care-journeys',
  '/engage',
  '/active-protocols',
  '/scheduling',
  '/monitor',
  '/calendar',
  '/campaigns',
  '/protocols',
  '/voice-lab',
]);

function PageLoadingFallback() {
  return (
    <div className="cc-portal" role="status" aria-label="Loading">
      <Spinner />
    </div>
  );
}

function RouteRedirect({ to, children }: { to: string; children: ReactNode }) {
  useEffect(() => {
    if (window.location.pathname === to) return;
    window.history.replaceState({}, '', to);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, [to]);

  return <>{children}</>;
}

function App() {
  const [route, setRoute] = useState(window.location.pathname);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [user, setUser] = useState<{
    id: string;
    email: string;
    name: string;
    role: string;
    professionalRole?: string | null;
    termsAccepted?: boolean;
  } | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(true);
  useEffect(() => {
    // Check for existing authentication
    const token = localStorage.getItem('authToken');
    const storedUser = localStorage.getItem('user');

    if (token && storedUser) {
      try {
        const userData = JSON.parse(storedUser);
        api.setToken(token);
        setIsAuthenticated(true);
        setUser(userData);

        // Validate the cached token against the API. If it's stale/expired the
        // request 401s — clear auth and drop back to unauthenticated so the user
        // sees the landing/login page. Previously the failure was only logged, so
        // a stale token kept isAuthenticated=true; clicking Login then bounced to
        // /dashboard, whose own API call 401'd and hard-redirected to '/', i.e.
        // the login→landing flash-loop.
        api
          .getCurrentUser()
          .then(
            (freshUserData: {
              id: string;
              email: string;
              name: string;
              role: string;
              professionalRole?: string | null;
              termsAccepted?: boolean;
              department?: string | null;
            }) => {
              setUser(freshUserData);
              localStorage.setItem('user', JSON.stringify(freshUserData));
              window.dispatchEvent(new Event('auth-changed'));
            }
          )
          .catch((err: unknown) => {
            console.error('Cached session is no longer valid; signing out:', err);
            api.setToken(null);
            localStorage.removeItem('user');
            setIsAuthenticated(false);
            setUser(null);
            window.dispatchEvent(new Event('auth-changed'));
          })
          .finally(() => {
            setCheckingAuth(false);
          });
        return;
      } catch {
        // Invalid stored data, clear it
        localStorage.removeItem('authToken');
        localStorage.removeItem('user');
      }
    }

    setCheckingAuth(false);
  }, []);

  useEffect(() => {
    // Simple client-side routing
    const handlePopState = () => {
      setRoute(window.location.pathname);
    };

    const handlePushState = () => {
      setRoute(window.location.pathname);
    };

    // Intercept pushState calls
    const originalPushState = window.history.pushState;
    window.history.pushState = function (...args) {
      originalPushState.apply(this, args);
      handlePushState();
    };

    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
      window.history.pushState = originalPushState;
    };
  }, []);

  useEffect(() => {
    // A 401 from any API call (expired/invalid token) asks the app to sign out.
    // Reset auth state reactively so routing falls back to the landing/login
    // page — no hard reload, no flash-loop.
    const handleUnauthorized = () => {
      setIsAuthenticated(false);
      setUser(null);
    };
    window.addEventListener('auth:unauthorized', handleUnauthorized);
    return () => window.removeEventListener('auth:unauthorized', handleUnauthorized);
  }, []);

  const handleLogin = (
    token: string,
    userData: {
      id: string;
      email: string;
      name: string;
      role: string;
      professionalRole?: string | null;
      termsAccepted?: boolean;
    }
  ) => {
    api.setToken(token);
    setIsAuthenticated(true);
    setUser(userData);
    window.dispatchEvent(new Event('auth-changed'));
  };

  // Show login page if not authenticated (except for patient-app which is public)
  if (checkingAuth) {
    return <PageLoadingFallback />;
  }

  // Patient app doesn't require auth and doesn't get TopBar
  if (!isWcmRuntime && PatientApp && (route === '/patient-app' || route.startsWith('/patient-app'))) {
    return (
      <Suspense fallback={<PageLoadingFallback />}>
        <PatientApp />
      </Suspense>
    );
  }

  if (!isWcmRuntime && ChatPage && (route === '/chat' || route.startsWith('/chat'))) {
    return (
      <Suspense fallback={<PageLoadingFallback />}>
        <ChatPage />
      </Suspense>
    );
  }

  // The root URL of www.medcomm.app always shows the public landing page first,
  // regardless of authentication status. Authenticated users can continue to the
  // app via /dashboard (the TopBar/landing CTAs link there).
  // The other marketing paths are real, prerendered URLs (see scripts/prerender.mjs)
  // that render the landing page deep-linked to their section.
  if (
    !isWcmRuntime &&
    LandingPage &&
    ['/', '/landing', '/roi', '/evidence', '/safety'].includes(
      route.replace(/\/+$/, '') || '/'
    )
  ) {
    return (
      <Suspense fallback={<PageLoadingFallback />}>
        <LandingPage />
      </Suspense>
    );
  }

  // Public self-serve enrollment (Individual & Family): real funnel when the
  // backend flag is on, early-access capture otherwise (SignupPage decides).
  if (!isWcmRuntime && SignupPage && route === '/signup') {
    return (
      <Suspense fallback={<PageLoadingFallback />}>
        <SignupPage />
      </Suspense>
    );
  }

  // QR discharge onboarding: a quick subpage of /signup and its printable
  // handout. Old printed /join links redirect here. Public; POST /api/join
  // 503s unless FEATURE_QR_ONBOARDING.
  const quickRoute = route.replace(/\/+$/, '');
  if (!isWcmRuntime && (quickRoute === '/join' || quickRoute === '/join/handout')) {
    return (
      <RouteRedirect to={redirectTargetForLegacyJoin(quickRoute, window.location.search) ?? '/signup/quick'}>
        {null}
      </RouteRedirect>
    );
  }
  if (!isWcmRuntime && JoinHandoutPage && quickRoute === '/signup/quick/handout') {
    return (
      <Suspense fallback={<PageLoadingFallback />}>
        <JoinHandoutPage />
      </Suspense>
    );
  }
  if (!isWcmRuntime && SignupQuickPage && quickRoute === '/signup/quick') {
    return (
      <Suspense fallback={<PageLoadingFallback />}>
        <SignupQuickPage />
      </Suspense>
    );
  }

  // Tester workflow: a public, no-login page where a tester plays one made-up
  // ED patient through two Heather calls. /api/tester 404s unless
  // FEATURE_TESTER_WORKFLOW.
  if (!isWcmRuntime && TesterPage && quickRoute === '/try') {
    return (
      <Suspense fallback={<PageLoadingFallback />}>
        <TesterPage />
      </Suspense>
    );
  }

  if (route === '/login') {
    if (isAuthenticated) {
      return <RouteRedirect to="/dashboard">{null}</RouteRedirect>;
    }

    return (
      <Suspense fallback={<PageLoadingFallback />}>
        <LoginPage onLogin={handleLogin} />
      </Suspense>
    );
  }

  // Unauthenticated visitors always see the public landing page at the root URL.
  // They can navigate to /login explicitly (or via a CTA on the landing page) to sign in.
  if (!isAuthenticated) {
    if (isWcmRuntime) {
      return (
        <Suspense fallback={<PageLoadingFallback />}>
          <LoginPage onLogin={handleLogin} />
        </Suspense>
      );
    }

    return (
      <Suspense fallback={<PageLoadingFallback />}>
        {LandingPage ? <LandingPage /> : null}
      </Suspense>
    );
  }

  // Parse route
  const patientMatch = route.match(/^\/patient\/(.+)$/);
  const interactionSummaryMatch = route.match(/^\/interaction\/(.+)\/summary$/);
  const conversationReviewMatch = route.match(/^\/reviews\/(.+)$/);
  const ccPatientMatch = route.match(/^\/clinician-dashboard\/patient\/(.+)$/);
  const ccAlertMatch = route.match(/^\/clinician-dashboard\/alert\/(.+)$/);
  // Legacy /command-center paths redirect to the renamed /clinician-dashboard route.
  const legacyCcMatch = route.match(/^\/command-center(\/.*)?$/);

  // Role-driven view gating (see lib/roleAccess.ts).
  const isAdmin = user?.role === 'admin';
  const canReviewConversations = roleCanReview(user?.role);
  // CC-13: `case_manager` logins are Brock's care managers — simplified home,
  // escalation-first alert screen, no admin surfaces.
  const careManagerView = isCareManager(user?.role);
  // CS5: clinical_reviewer sees ONLY the Clinical Studio (API-enforced too).
  const reviewerView = isClinicalReviewer(user?.role);

  // Determine which main tab is active based on current route.
  const getActiveMainTab = (): MainTab => {
    if (ADMIN_ROUTES.some(adminRoute => route.startsWith(adminRoute) && adminRoute !== '/')) {
      return 'admin';
    }
    return 'my-patients';
  };

  const activeMainTab = getActiveMainTab();

  const renderHomePage = () => {
    if (features.careTeamCommandCenter) return <CommandCenter />;
    if (features.redesignedDashboard) return <DashboardHome />;
    return <LegacyDashboard />;
  };

  // Render page based on route with role-based access control
  const renderPage = () => {
    // Test: Call Verification Tester (accessible to all authenticated users, checked early)
    if (route === '/call-verification-tester') {
      return (
        <Suspense fallback={<PageLoadingFallback />}>
          <CallVerificationTester />
        </Suspense>
      );
    }

    // Clinical Studio reviewers (CS5): the studio is their entire app —
    // whatever the route, they get the studio (server rejects everything else
    // anyway via the requireAuth allowlist).
    if (reviewerView) {
      return <StudioPage />;
    }
    // Clinical Studio has its own page under My Patients (it used to live as a
    // tab inside the Admin console). Any clinician may open it; the server is
    // the access boundary and StudioPage renders its own "not available"
    // state if this role or the flag says no.
    if (route === '/studio') {
      return <StudioPage />;
    }
    // Removed Admin pages (Patients / Journeys / Active Protocols and their
    // legacy aliases) now redirect to the dashboard.
    if (REMOVED_ROUTE_REDIRECTS.has(route)) {
      return <RouteRedirect to="/dashboard">{renderHomePage()}</RouteRedirect>;
    }

    // Care-manager view (CC-13): only clinical surfaces are reachable. The
    // clinician dashboard itself is now the SAME redesigned Command Center that
    // admins see (home + Population), so the experience is identical for every
    // member. Genuinely admin/dev surfaces (evals, LangSmith, feedback, reviews,
    // playground, pilot metrics, admin dashboard) still redirect to
    // the dashboard home. Escalation alerts open the escalation-first screen.
    if (careManagerView) {
      if (ccAlertMatch) return <AlertActionScreen escalationId={ccAlertMatch[1]} />;
      if (ccPatientMatch) return <CommandPatientProfile patientId={ccPatientMatch[1]} />;
      if (route === '/escalations') return <EscalationsPage />;
      if (interactionSummaryMatch) return <InteractionSummaryPage />;
      if (patientMatch) return <PatientDetailPage patientId={patientMatch[1]} />;
      if (route === '/population') return <PopulationMonitor />;
      if (route === '/clinician-dashboard/heather-activity') return <HeatherActivityWeekly />;
      // Billing simulation — fictional HF archetype, discharge → navigation.
      if (route === '/clinician-dashboard/billing-simulation') return <BillingSimulation />;
      if (route === '/clinician-dashboard/appointment-follow-ups') return <AppointmentFollowUps />;
      if (route === '/clinician-dashboard/sdoh-codes') return <SdohCodeBank />;
      // Patient-sent papers (FEATURE_DISCHARGE_PHOTOS): discharge photos to review.
      if (route === '/clinician-dashboard/discharge-photos') return <DischargePhotoReview />;
      // Visit summaries (FEATURE_PATIENT_SUMMARY): after-call summary texts to review.
      if (route === '/clinician-dashboard/patient-summaries') return <PatientSummaryReview />;
      if (route === '/clinician-dashboard/study-wrap-up') return <StudyWrapUpList />;
      // Resolution ledger — what Heather handled, and what the team still owns.
      if (route === '/clinician-dashboard/resolution-ledger') return <ResolutionLedger />;
      // Episode simulation — three fictional ED archetypes, seven days each.
      if (route === '/clinician-dashboard/episode-simulation') return <EpisodeSimulation />;
      if (route === '/clinician-dashboard/population-conductor') return <PopulationConductor />;
      // Navigator queue — the exceptions Heather could not close herself.
      if (route === '/clinician-dashboard/navigator') return <NavigatorQueue />;
      // ED knowledge bank content gaps — admin + ED department (API-enforced).
      if (route === '/clinician-dashboard/content-gaps') return <ContentGaps />;
      // ED episode closure notes — admin + ED department (API-enforced).
      if (route === '/clinician-dashboard/episode-closures') return <EpisodeClosures />;
      // ED tester guide — static how-to for the ED team (admin + ED department).
      if (route === '/clinician-dashboard/ed-tester-guide') return <EdTesterGuide />;
      // Pathway scoreboard — "N patients this week, K need a human today."
      if (route === '/clinician-dashboard/pathway') return <PathwayScoreboard />;
      // Enrolling a patient and correcting their parsed discharge summary is
      // care-manager work. Needs its own case: the allowlist fallback below
      // renders the dashboard home, not the page that was asked for.
      if (route === '/patient-enrollment') return <PatientEnrollmentPage />;
      if (route === '/studio') return <StudioPage />;
      if (route === '/clinician-dashboard') return <CommandCenter />;
      if (isRouteAllowedForCareManager(route)) return <CommandCenter />;
      return <RouteRedirect to="/dashboard"><CommandCenter /></RouteRedirect>;
    }

    // Evals page - accessible to all authenticated users
    if (!isWcmRuntime && EvalsPage && route === '/evals') {
      return <EvalsPage />;
    }

    // LangSmith page - accessible to all authenticated users
    if (!isWcmRuntime && LangSmithPage && route === '/langsmith') {
      return <LangSmithPage />;
    }

    // Admin-only routes - fall back to the dashboard home if not admin
    if (!isWcmRuntime && FeedbackReviewPage && route === '/feedback') {
      return isAdmin ? <FeedbackReviewPage /> : renderHomePage();
    }
    if (route === '/reviews') {
      return canReviewConversations ? <ConversationReviewsPage /> : renderHomePage();
    }
    if (conversationReviewMatch) {
      return canReviewConversations ? (
        <ConversationReviewsPage transcriptId={conversationReviewMatch[1]} />
      ) : (
        renderHomePage()
      );
    }
    if (route === '/heather-prompt') {
      // Protocol step 8: clinicians read Heather's prompt and propose revisions;
      // developers approve. Same audience as conversation reviews.
      return canReviewConversations ? <HeatherPromptPage /> : renderHomePage();
    }
    if (route === '/admin') {
      return isAdmin ? <AdminDashboardPage /> : renderHomePage();
    }
    if (route === '/admin/roundstone-demo') {
      return isAdmin && !isWcmRuntime ? <RoundstoneDemoPage /> : renderHomePage();
    }
    if (route === '/product-feedback') {
      // Clinician input layer: triaged feedback proposals, approved by the
      // engineering on-call (developer/admin) — same audience as prompt-proposal
      // approval.
      return isAdmin || user?.role === 'developer' ? <ProductFeedbackPage /> : renderHomePage();
    }

    // Clinician Dashboard (feature-flagged bold redesign)
    if (features.careTeamCommandCenter) {
      if (legacyCcMatch) {
        return (
          <RouteRedirect to={`/clinician-dashboard${legacyCcMatch[1] ?? ''}`}>
            <CommandCenter />
          </RouteRedirect>
        );
      }
      if (ccAlertMatch) return <AlertActionScreen escalationId={ccAlertMatch[1]} />;
      if (ccPatientMatch) return <CommandPatientProfile patientId={ccPatientMatch[1]} />;
      if (route === '/clinician-dashboard') return <CommandCenter />;
      // Population Monitor — the whole enrolled pilot at a glance.
      if (route === '/population') return <PopulationMonitor />;
      // Pilot Metrics — the TCM-shadow north-star scoreboard + CSV export.
      if (route === '/pilot-metrics' || route === '/clinician-dashboard/pilot-metrics') {
        return <PilotMetrics />;
      }
      // Heather Activity — weekly evidence rollup (Laura's units).
      if (route === '/clinician-dashboard/heather-activity') return <HeatherActivityWeekly />;
      // Billing simulation — fictional HF archetype, discharge → navigation.
      if (route === '/clinician-dashboard/billing-simulation') return <BillingSimulation />;
      if (route === '/clinician-dashboard/appointment-follow-ups') return <AppointmentFollowUps />;
      if (route === '/clinician-dashboard/sdoh-codes') return <SdohCodeBank />;
      // Patient-sent papers (FEATURE_DISCHARGE_PHOTOS): discharge photos to review.
      if (route === '/clinician-dashboard/discharge-photos') return <DischargePhotoReview />;
      // Visit summaries (FEATURE_PATIENT_SUMMARY): after-call summary texts to review.
      if (route === '/clinician-dashboard/patient-summaries') return <PatientSummaryReview />;
      if (route === '/clinician-dashboard/study-wrap-up') return <StudyWrapUpList />;
      // Resolution ledger — what Heather handled, and what the team still owns.
      if (route === '/clinician-dashboard/resolution-ledger') return <ResolutionLedger />;
      // Episode simulation — three fictional ED archetypes, seven days each.
      if (route === '/clinician-dashboard/episode-simulation') return <EpisodeSimulation />;
      // Population conductor — who needs a human today (Laura's units).
      if (route === '/clinician-dashboard/population-conductor') return <PopulationConductor />;
      // Navigator queue — the exceptions Heather could not close herself.
      if (route === '/clinician-dashboard/navigator') return <NavigatorQueue />;
      // ED knowledge bank content gaps — admin + ED department (API-enforced).
      if (route === '/clinician-dashboard/content-gaps') return <ContentGaps />;
      // ED episode closure notes — admin + ED department (API-enforced).
      if (route === '/clinician-dashboard/episode-closures') return <EpisodeClosures />;
      // ED tester guide — static how-to for the ED team (admin + ED department).
      if (route === '/clinician-dashboard/ed-tester-guide') return <EdTesterGuide />;
      // Pathway scoreboard — "N patients this week, K need a human today."
      if (route === '/clinician-dashboard/pathway') return <PathwayScoreboard />;
    }

    // Regular routes accessible by all authenticated users
    if (route === '/' || route === '/dashboard') {
      return renderHomePage();
    }
    if (route === '/patient-enrollment') return <PatientEnrollmentPage />;
    if (route === '/updates' || route === '/feed') {
      return <RouteRedirect to="/dashboard">{renderHomePage()}</RouteRedirect>;
    }
    if (route === '/escalations') return <EscalationsPage />;
    if (!isWcmRuntime && PlaygroundPage && (route === '/playground' || route === '/analytics')) {
      return <PlaygroundPage />;
    }
    if (interactionSummaryMatch) return <InteractionSummaryPage />;
    if (patientMatch) return <PatientDetailPage patientId={patientMatch[1]} />;

    return <DashboardHome />;
  };

  // All other routes get TopBar and SubNavBar (SubNavBar hidden on playground)
  const hideSubNav = route === '/playground' || route === '/analytics';
  const isPatientProfile =
    /\/clinician-dashboard\/patient\//.test(route) ||
    /\/command-center\/patient\//.test(route) ||
    /^\/patient\/[^/]+/.test(route);

  return (
    <>
      <TopBar userRole={user?.role} />
      {!hideSubNav && (
        <SubNavBar
          activeMainTab={activeMainTab}
          userRole={user?.role}
        />
      )}
      <div className="app-content-zoom-container">
        <div className="app-content-zoom">
          <div className={`cc-root cc-root--fill${isPatientProfile ? ' cc-root--no-waves' : ''}`}>
            {!isPatientProfile && <BrandWaves />}
            <Suspense fallback={<PageLoadingFallback />}>
              {renderPage()}
            </Suspense>
          </div>
        </div>
      </div>
      {/* One toaster for the whole authenticated shell — mounted outside the
          zoom container so toasts are full-size and never sit under page content. */}
      <Toaster />
    </>
  );
}

export default App;
