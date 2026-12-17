/**
 * SubNavBar Component
 * Secondary navigation bar that appears below TopBar
 * Shows different navigation items based on the active main tab (MyPatients or Admin)
 */

import { useState, useEffect } from 'react';
import { useI18n } from '../lib/i18n';
import { api } from '../api';
import { features } from '../config/features';
import { isClinicalReviewer } from '../lib/roleAccess';

export type MainTab = 'my-patients' | 'admin';

interface SubNavItem {
  path: string;
  label: string;
  labelKey?: string;
  icon?: React.ReactNode;
}

interface SubNavBarProps {
  activeMainTab: MainTab;
  userRole?: string | null;
}

// MyPatients sub-navigation items.
// Trimmed (2026-08-24) to the four surfaces the pilot actually runs on:
// Clinician Dashboard, Enroll, Population, Clinical Studio. Escalations,
// Reviews, Heather's Prompt and Product Feedback are off the nav for now —
// their routes still resolve, so a direct link keeps working.
const MY_PATIENTS_ITEMS: SubNavItem[] = [
  // When the Command Center is enabled it becomes the home dashboard, so the
  // "Today" tab routes to it directly (no separate nav entry needed).
  { path: '/dashboard', label: features.careTeamCommandCenter ? 'Clinician Dashboard' : 'Today' },
  { path: '/patient-enrollment', label: 'Enroll' },
  // Population Monitor — whole enrolled pilot at a glance (Command Center only).
  ...(features.careTeamCommandCenter ? [{ path: '/population', label: 'Population' }] : []),
];

// Admin sub-navigation items
const ADMIN_ITEMS: SubNavItem[] = [
  { path: '/admin', label: 'Admin' },
  // The Roundstone demo (simulated, admins only). Never in the WCM pilot build.
  ...(import.meta.env.MODE === 'wcm' ? [] : [{ path: '/admin/roundstone-demo', label: 'Roundstone demo' }]),
];

/**
 * Whether the Clinical Studio tab belongs in this user's nav. The server is
 * the authority on both halves of the answer — the FEATURE_CLINICAL_STUDIO
 * flag and whether this role may run a session — so we just ask it, rather
 * than duplicating the role list in the client. `enabled: false` (including
 * the 404 the flag gate returns when the studio is off) hides the tab.
 */
function useStudioEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .request<{ enabled: boolean }>('/api/clinical-studio/status')
      .then((res) => {
        if (!cancelled) setEnabled(Boolean(res.enabled));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return enabled;
}

/**
 * Whether the Billing simulation tab belongs in the nav. Same contract as the
 * studio: the server owns the FEATURE_BILLING_SIMULATION answer, the client
 * just asks. Any failure hides the tab.
 */
function useBillingSimulationEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .request<{ enabled: boolean }>('/api/billing-simulation/status')
      .then((res) => {
        if (!cancelled) setEnabled(Boolean(res.enabled));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return enabled;
}

/**
 * Whether the Appointment follow-ups tab belongs in the nav. Server-owned
 * (FEATURE_APPOINTMENT_FOLLOWUP); any failure hides the tab.
 */
/** SDOH code bank tab: shown only when FEATURE_SDOH_CODE_CAPTURE is on. */
function useSdohCodeBankEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let cancelled = false;
    api
      .request<{ enabled: boolean }>('/api/sdoh-codes/status')
      .then((res) => {
        if (!cancelled) setEnabled(Boolean(res.enabled));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return enabled;
}

/** Patient-sent papers tab: shown only when FEATURE_DISCHARGE_PHOTOS is on. */
function useDischargePhotosEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let cancelled = false;
    api
      .request<{ enabled: boolean }>('/api/discharge-photos/status')
      .then((res) => {
        if (!cancelled) setEnabled(Boolean(res.enabled));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return enabled;
}

/** Visit summaries tab: shown only when FEATURE_PATIENT_SUMMARY is on. */
function usePatientSummariesEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let cancelled = false;
    api
      .request<{ enabled: boolean }>('/api/patient-summaries/status')
      .then((res) => {
        if (!cancelled) setEnabled(Boolean(res.enabled));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return enabled;
}

/** ED pilot program (D14): the "Study wrap-up" tab, shown while ED_SAFETY_OPS is on. */
function useStudyWrapUpEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let cancelled = false;
    api
      .request<{ enabled: boolean }>('/api/study-wrap-up/status')
      .then((res) => {
        if (!cancelled) setEnabled(Boolean(res.enabled));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return enabled;
}

function useAppointmentFollowUpsEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .request<{ enabled: boolean }>('/api/appointment-followups/status')
      .then((res) => {
        if (!cancelled) setEnabled(Boolean(res.enabled));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return enabled;
}

/**
 * Whether the "What Heather handled" (resolution ledger) tab belongs in the
 * nav. Server-owned (FEATURE_ED_TRANSITIONS); any failure hides the tab.
 */
function useResolutionLedgerEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .request<{ enabled: boolean }>('/api/heather-activity/resolution-ledger/status')
      .then((res) => {
        if (!cancelled) setEnabled(Boolean(res.enabled));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return enabled;
}

/**
 * Whether the Episode simulation tab belongs in the nav. Server-owned
 * (FEATURE_ED_TRANSITIONS); any failure hides the tab.
 */
function useEpisodeSimulationEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .request<{ enabled: boolean }>('/api/ed-episode-simulation/status')
      .then((res) => {
        if (!cancelled) setEnabled(Boolean(res.enabled));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return enabled;
}

/**
 * Whether the ED "Episode closures" tab belongs in the nav. Server-owned: the
 * status probe 404s with FEATURE_ED_EPISODE_TRACKING off and 403s for anyone
 * who is not admin or ED department. Any failure hides the tab.
 */
function useEpisodeClosuresEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .request<{ enabled: boolean }>('/api/ed-episodes/status')
      .then((res) => {
        if (!cancelled) setEnabled(Boolean(res.enabled));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return enabled;
}

/**
 * Whether the ED "Content gaps" tab belongs in the nav. Server-owned: the
 * status probe 404s with FEATURE_ED_KNOWLEDGE_BANK off and 403s for anyone
 * who is not admin or ED department. Any failure hides the tab.
 */
function useContentGapsEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .request<{ enabled: boolean }>('/api/ed-knowledge/status')
      .then((res) => {
        if (!cancelled) setEnabled(Boolean(res.enabled));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return enabled;
}

/**
 * Whether the Navigator queue tab belongs in the nav. Server-owned
 * (FEATURE_ED_TRANSITIONS); any failure hides the tab.
 */
function useNavigatorQueueEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .request<{ enabled: boolean }>('/api/heather-activity/navigator-queue/status')
      .then((res) => {
        if (!cancelled) setEnabled(Boolean(res.enabled));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return enabled;
}

/**
 * Whether the Pathway scoreboard tab belongs in the nav. Server-owned
 * (FEATURE_ED_TRANSITIONS); any failure hides the tab.
 */
function usePathwayScoreboardEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .request<{ enabled: boolean }>('/api/heather-activity/pathway-scoreboard/status')
      .then((res) => {
        if (!cancelled) setEnabled(Boolean(res.enabled));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return enabled;
}

export default function SubNavBar({ activeMainTab, userRole }: SubNavBarProps) {
  const { t } = useI18n();
  const [currentPath, setCurrentPath] = useState(window.location.pathname);

  useEffect(() => {
    const handlePopState = () => {
      setCurrentPath(window.location.pathname);
    };

    window.addEventListener('popstate', handlePopState);
    const interval = setInterval(() => {
      if (window.location.pathname !== currentPath) {
        setCurrentPath(window.location.pathname);
      }
    }, 100);

    return () => {
      window.removeEventListener('popstate', handlePopState);
      clearInterval(interval);
    };
  }, [currentPath]);

  const navigate = (path: string) => {
    window.history.pushState({}, '', path);
    setCurrentPath(path);
  };

  const isActive = (path: string) => {
    if (path === '/dashboard') {
      return currentPath === '/' || currentPath === '' || currentPath === '/dashboard';
    }
    if (path === '/patients' && currentPath.startsWith('/patient/')) {
      return true;
    }
    // '/admin' and '/admin/roundstone-demo' are siblings in the nav, not parent and child.
    if (path === '/admin') return currentPath === '/admin';
    return currentPath.startsWith(path);
  };

  // Clinical Studio — its own page under My Patients (it used to be a tab
  // inside the Admin console). Every clinician the server admits gets it, so
  // the nav entry follows the server's answer rather than a role check here.
  const studioItems: SubNavItem[] = useStudioEnabled()
    ? [{ path: '/studio', label: 'Clinical Studio' }]
    : [];
  // Care managers see the same four surfaces as everyone else — the nav no
  // longer differs by role, so there is nothing left to branch on here.
  const billingSimulationItems: SubNavItem[] = useBillingSimulationEnabled()
    ? [{ path: '/clinician-dashboard/billing-simulation', label: 'Billing simulation' }]
    : [];
  const appointmentFollowUpItems: SubNavItem[] = useAppointmentFollowUpsEnabled()
    ? [{ path: '/clinician-dashboard/appointment-follow-ups', label: 'Appointment follow-ups' }]
    : [];
  const sdohCodeBankItems: SubNavItem[] = useSdohCodeBankEnabled()
    ? [{ path: '/clinician-dashboard/sdoh-codes', label: 'SDOH code bank' }]
    : [];
  const studyWrapUpItems: SubNavItem[] = useStudyWrapUpEnabled()
    ? [{ path: '/clinician-dashboard/study-wrap-up', label: 'Study wrap-up' }]
    : [];
  const dischargePhotoItems: SubNavItem[] = useDischargePhotosEnabled()
    ? [{ path: '/clinician-dashboard/discharge-photos', label: 'Patient-sent papers' }]
    : [];
  const patientSummaryItems: SubNavItem[] = usePatientSummariesEnabled()
    ? [{ path: '/clinician-dashboard/patient-summaries', label: 'Visit summaries' }]
    : [];
  const episodeSimulationItems: SubNavItem[] = useEpisodeSimulationEnabled()
    ? [{ path: '/clinician-dashboard/episode-simulation', label: 'Episode simulation' }]
    : [];
  const resolutionLedgerItems: SubNavItem[] = useResolutionLedgerEnabled()
    ? [{ path: '/clinician-dashboard/resolution-ledger', label: 'What Heather handled' }]
    : [];
  const navigatorQueueItems: SubNavItem[] = useNavigatorQueueEnabled()
    ? [{ path: '/clinician-dashboard/navigator', label: 'Navigator queue' }]
    : [];
  // The ED tester guide rides the same probe as Content gaps (admin + ED
  // department, FEATURE_ED_KNOWLEDGE_BANK on) — one request, two tabs.
  const contentGapsEnabled = useContentGapsEnabled();
  const contentGapsItems: SubNavItem[] = contentGapsEnabled
    ? [{ path: '/clinician-dashboard/content-gaps', label: 'Content gaps' }]
    : [];
  const edTesterGuideItems: SubNavItem[] = contentGapsEnabled
    ? [{ path: '/clinician-dashboard/ed-tester-guide', label: 'Tester guide' }]
    : [];
  const episodeClosuresItems: SubNavItem[] = useEpisodeClosuresEnabled()
    ? [{ path: '/clinician-dashboard/episode-closures', label: 'Episode closures' }]
    : [];
  const pathwayScoreboardItems: SubNavItem[] = usePathwayScoreboardEnabled()
    ? [{ path: '/clinician-dashboard/pathway', label: 'Pathway scoreboard' }]
    : [];
  const myPatientsItems = [
    ...MY_PATIENTS_ITEMS,
    ...navigatorQueueItems,
    ...appointmentFollowUpItems,
    ...studyWrapUpItems,
    ...sdohCodeBankItems,
    ...dischargePhotoItems,
    ...patientSummaryItems,
    ...resolutionLedgerItems,
    ...studioItems,
    ...billingSimulationItems,
    ...episodeSimulationItems,
    ...pathwayScoreboardItems,
    ...contentGapsItems,
    ...episodeClosuresItems,
    ...edTesterGuideItems,
  ];
  // Clinical reviewers get the studio on every route (App.tsx), so the other
  // tabs would all be dead ends for them — show only the one that is real.
  const items = isClinicalReviewer(userRole)
    ? studioItems
    : activeMainTab === 'my-patients' ? myPatientsItems : ADMIN_ITEMS;

  return (
    <div className="relative z-10 border-b border-[var(--border)] bg-white/90 backdrop-blur">
      {/* Same frame as the TopBar and `.cc-page`; the -ml keeps the first
          label's text (not its hit area) on the shared left edge. */}
      <div className="mx-auto max-w-[1200px] px-6 lg:px-8">
        <nav className="-ml-3 flex items-center gap-1 overflow-x-auto" aria-label="Section">
          {items.map((item) => {
            const active = isActive(item.path);
            return (
              <button
                key={item.path}
                onClick={() => navigate(item.path)}
                aria-current={active ? 'page' : undefined}
                className={`relative h-12 whitespace-nowrap px-3 text-sm transition-colors ${active
                  ? 'font-semibold text-[#1f2b37]'
                  : 'font-medium text-gray-500 hover:text-[#1f2b37]'
                  }`}
              >
                {item.labelKey ? t(item.labelKey) : item.label}
                {active && (
                  <span className="absolute inset-x-3 bottom-0 h-[3px] rounded-t-full bg-[#F27F68]" />
                )}
              </button>
            );
          })}
        </nav>
      </div>
    </div>
  );
}
