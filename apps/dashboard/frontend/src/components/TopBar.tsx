/**
 * Top Bar Component
 * Global navigation bar with logo, main tabs (My Patients, Admin), and profile menu
 */

import { useState, useEffect } from 'react';
import { useI18n } from '../lib/i18n';
import { dashboardWS } from '../lib/dashboard-websocket';
import { ESCALATIONS_CHANGED_EVENT } from '../lib/escalationRefresh';
import { api } from '../api';
import BrandLogo from './BrandLogo';
import OrgBrandBadge from './OrgBrandBadge';
import LanguageMenu from './LanguageMenu';
import ProfileMenu from './ProfileMenu';
import { features } from '../config/features';
import { isCareManager } from '../lib/roleAccess';

interface TopBarProps {
  hideNav?: boolean;
  userRole?: string | null;
}

interface NotificationItem {
  id: string;
  title: string;
  description: string;
  time: string;
  read: boolean;
  type?: 'memory' | 'escalation' | 'scheduling' | 'review';
  escalationId?: string;
  schedulingId?: string;
  patientId?: string;
  isCareTeamSummary?: boolean;
  /** CC-11: deep link for reviewer-comment pings (e.g. /reviews/{transcriptId}). */
  reviewLink?: string;
  /** Durable server-side notification id (Protocol step 8) — mark read on click. */
  durableId?: string;
}

/** CC-11: reviewer left a comment on a conversation (developer ping). */
interface ReviewCommentEventPayload {
  transcriptId: string;
  callSid?: string | null;
  commenterFirstName?: string;
  dashboardLink?: string;
  createdAt?: string;
}

interface EscalationEventPayload {
  id: string;
  patientId: string;
  level: 'moderate' | 'urgent' | 'emergency';
  reason: string;
  promptType?: string;
  createdAt: string;
  patient?: {
    id: string;
    firstName?: string;
    lastName?: string;
    phone?: string;
  };
}

// Define which routes belong to the admin tab
const ADMIN_ROUTES = ['/admin'];

export default function TopBar({ hideNav = false, userRole = null }: TopBarProps) {
  const { t } = useI18n();
  const [currentPath, setCurrentPath] = useState(window.location.pathname);
  const [showNotifications, setShowNotifications] = useState(false);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [resolvedUserRole, setResolvedUserRole] = useState<string>('user');

  // Get user role from props (preferred), with localStorage fallback.
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const fromStorage = () => {
      const storedUser = localStorage.getItem('user');
      if (!storedUser) return 'user';
      try {
        const userData = JSON.parse(storedUser) as { role?: string };
        return userData.role || 'user';
      } catch {
        return 'user';
      }
    };

    setResolvedUserRole(userRole || fromStorage());

    const onStorage = (e: StorageEvent) => {
      if (e.key === 'user') {
        setResolvedUserRole(userRole || fromStorage());
      }
    };

    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [userRole]);

  useEffect(() => {
    const handlePopState = () => {
      setCurrentPath(window.location.pathname);
    };

    window.addEventListener('popstate', handlePopState);
    // Also listen for navigation changes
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

  useEffect(() => {
    // Ensure dashboard websocket is connected for real-time alerts
    dashboardWS.connect().catch(() => {
      // fallback handled inside dashboardWS (polling)
    });

    // Dashboard notifications are limited to escalations — memory updates and
    // scheduling requests no longer raise bell notifications.

    // Listen for escalation events
    const unsubscribeEscalation = dashboardWS.on('escalation:created', (escalation: EscalationEventPayload) => {
      const patientName =
        escalation.patient?.firstName || escalation.patient?.lastName
          ? `${escalation.patient?.firstName || ''} ${escalation.patient?.lastName || ''}`.trim()
          : 'Unknown Patient';

      const levelLabels: Record<string, string> = {
        emergency: '🚨 Emergency',
        urgent: '⚠️ Urgent',
        moderate: '📋 Moderate',
      };
      const levelLabel = levelLabels[escalation.level] || escalation.level;

      // Format the time - use createdAt from escalation or current time
      const escalationTime = escalation.createdAt
        ? new Date(escalation.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

      const notificationId = `escalation-${escalation.id}`;
      setNotifications((prev) => {
        if (prev.some((item) => item.id === notificationId)) {
          return prev;
        }
        return [
          {
            id: notificationId,
            title: `${levelLabel} Escalation`,
            description: `${patientName}: ${escalation.reason}`,
            time: escalationTime,
            read: false,
            type: 'escalation',
            escalationId: escalation.id,
            patientId: escalation.patientId || escalation.patient?.id,
          },
          ...prev,
        ];
      });
    });

    const buildEscalationNotification = (escalation: EscalationEventPayload): NotificationItem => {
      const patientName =
        escalation.patient?.firstName || escalation.patient?.lastName
          ? `${escalation.patient?.firstName || ''} ${escalation.patient?.lastName || ''}`.trim()
          : 'Unknown Patient';

      const levelLabels: Record<string, string> = {
        emergency: '🚨 Emergency',
        urgent: '⚠️ Urgent',
        moderate: '📋 Moderate',
      };
      const levelLabel = levelLabels[escalation.level] || escalation.level;

      const escalationTime = escalation.createdAt
        ? new Date(escalation.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

      return {
        id: `escalation-${escalation.id}`,
        title: `${levelLabel} Escalation`,
        description: `${patientName}: ${escalation.reason}`,
        time: escalationTime,
        read: false,
        type: 'escalation',
        escalationId: escalation.id,
        patientId: escalation.patientId || escalation.patient?.id,
      };
    };

    const seedUnreviewedEscalations = () => {
      api
        .getEscalations({ status: 'unreviewed' })
        .then((escalations) => {
          if (!escalations.length) return;
          setNotifications((prev) => {
            const existingIds = new Set(prev.map((item) => item.id));
            const seeded = escalations
              .map((escalation) =>
                buildEscalationNotification({
                  id: escalation.id,
                  patientId: escalation.patientId,
                  level: escalation.level,
                  reason: escalation.reason,
                  createdAt: escalation.createdAt,
                  patient: escalation.patient
                    ? {
                        id: escalation.patient.id,
                        firstName: escalation.patient.firstName,
                        lastName: escalation.patient.lastName,
                      }
                    : undefined,
                })
              )
              .filter((item) => !existingIds.has(item.id));
            return seeded.length ? [...seeded, ...prev] : prev;
          });
        })
        .catch(() => {
          // Non-fatal — realtime events still populate the bell.
        });
    };

    const resyncEscalationNotifications = () => {
      api
        .getEscalations({ status: 'unreviewed' })
        .then((escalations) => {
          setNotifications((prev) => {
            const nonEscalation = prev.filter((item) => item.type !== 'escalation');
            const fresh = escalations.map((escalation) =>
              buildEscalationNotification({
                id: escalation.id,
                patientId: escalation.patientId,
                level: escalation.level,
                reason: escalation.reason,
                createdAt: escalation.createdAt,
                patient: escalation.patient
                  ? {
                      id: escalation.patient.id,
                      firstName: escalation.patient.firstName,
                      lastName: escalation.patient.lastName,
                    }
                  : undefined,
              })
            );
            return [...fresh, ...nonEscalation];
          });
        })
        .catch(() => {
          // Non-fatal — bell may be stale until reconnect.
        });
    };

    seedUnreviewedEscalations();

    const unsubscribeConnected = dashboardWS.on('connected', () => {
      seedUnreviewedEscalations();
    });

    const onEscalationsChanged = () => resyncEscalationNotifications();
    window.addEventListener(ESCALATIONS_CHANGED_EVENT, onEscalationsChanged);

    return () => {
      unsubscribeEscalation();
      unsubscribeConnected();
      window.removeEventListener(ESCALATIONS_CHANGED_EVENT, onEscalationsChanged);
    };
  }, []);

  // CC-11: reviewer-comment developer pings. Broadcast reaches every dashboard
  // client; only surface the bell item for developer/admin users.
  useEffect(() => {
    if (resolvedUserRole !== 'admin' && resolvedUserRole !== 'developer') return;

    const unsubscribeReview = dashboardWS.on(
      'review:comment_created',
      (review: ReviewCommentEventPayload) => {
        if (!review?.transcriptId) return;

        const notificationId = `review-${review.transcriptId}-${review.createdAt || ''}`;
        const time = review.createdAt
          ? new Date(review.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          : new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

        setNotifications((prev) => {
          if (prev.some((item) => item.id === notificationId)) {
            return prev;
          }
          return [
            {
              id: notificationId,
              title: '💬 New review comment',
              description: `${review.commenterFirstName || 'A reviewer'} commented on a conversation${
                review.callSid ? ` (call ${review.callSid})` : ''
              }`,
              time,
              read: false,
              type: 'review',
              reviewLink: review.dashboardLink || `/reviews/${review.transcriptId}`,
            },
            ...prev,
          ];
        });
      }
    );

    return () => {
      unsubscribeReview();
    };
  }, [resolvedUserRole]);

  // Protocol step 8: durable role-addressed pings (review comments, prompt
  // proposals) fetched at login — the WS/poll buffer only lasts 15 minutes.
  useEffect(() => {
    // Care managers get them too: appointment follow-up loops notify the care
    // team (at risk / attended / missed / unconfirmed). The server org-scopes them.
    if (
      resolvedUserRole !== 'admin' &&
      resolvedUserRole !== 'developer' &&
      resolvedUserRole !== 'case_manager'
    ) {
      return;
    }

    let cancelled = false;
    const fetchDurable = () => api
      .getDurableNotifications()
      .then(({ notifications: rows }) => {
        if (cancelled || !rows?.length) return;
        setNotifications((prev) => {
          const existing = new Set(prev.map((item) => item.id));
          const mapped = rows
            .filter((row) => !row.read && !existing.has(`durable-${row.id}`))
            .map((row) => ({
              id: `durable-${row.id}`,
              title:
                row.type === 'appointment_followup'
                  ? `📅 ${row.title}`
                  : row.type === 'prompt_proposal'
                    ? `✏️ ${row.title}`
                    : `💬 ${row.title}`,
              description: row.body || '',
              time: new Date(row.createdAt).toLocaleString([], {
                month: 'short',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
              }),
              read: false,
              type: 'review' as const,
              reviewLink: row.link || undefined,
              durableId: row.id,
            }));
          return mapped.length ? [...prev, ...mapped] : prev;
        });
      })
      .catch(() => {
        // Durable pings are best-effort; the live WS path still works.
      });
    void fetchDurable();
    // Loop notifications are operational, not just a next-morning digest.
    const timer = window.setInterval(() => void fetchDurable(), 120_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [resolvedUserRole]);

  const isAdmin = resolvedUserRole === 'admin';

  // Determine which main tab is active
  const getActiveMainTab = (): 'my-patients' | 'admin' | 'playground' => {
    if (currentPath.startsWith('/playground')) {
      return 'playground';
    }
    if (ADMIN_ROUTES.some(route => currentPath.startsWith(route) && route !== '/')) {
      return 'admin';
    }
    return 'my-patients';
  };

  const activeMainTab = getActiveMainTab();

  const navigate = (path: string) => {
    window.history.pushState({}, '', path);
    setCurrentPath(path);
  };

  const patientDetailPath = (patientId: string, tab?: string) => {
    const base = features.careTeamCommandCenter
      ? `/clinician-dashboard/patient/${patientId}`
      : `/patient/${patientId}`;
    return tab ? `${base}?tab=${tab}` : base;
  };

  const escalationDetailPath = (item: NotificationItem) => {
    if (features.careTeamCommandCenter && item.escalationId) {
      return `/clinician-dashboard/alert/${item.escalationId}`;
    }
    if (item.patientId) {
      return patientDetailPath(item.patientId, 'conversations');
    }
    return '/escalations';
  };

  useEffect(() => {
    if (showNotifications) {
      setNotifications((prev) =>
        prev.map((item) => ({
          ...item,
          read: true,
        }))
      );
    }
  }, [showNotifications]);

  const unreadCount = notifications.filter((item) => !item.read).length;
  const isPlaygroundActive = activeMainTab === 'playground';

  return (
    <div className="sticky top-0 z-20 border-b border-[#2c3a49] bg-[#1f2b37] shadow-[0_1px_0_rgba(255,255,255,0.04)_inset,0_6px_16px_-6px_rgba(4,19,38,0.35)]">
      {/* Same 1200 / 32px frame as `.cc-page` (1500 / 40px at zoom 0.8), so the
          logo and the page title share one left edge. */}
      <div className="mx-auto flex h-16 max-w-[1200px] items-center justify-between gap-3 px-6 lg:px-8">
        {/* Logo. On the narrowest phones the logo gives way (scales down
            inside its box) rather than the right-side controls sliding over it. */}
        <div className="flex min-w-0 items-center gap-8">
          <button onClick={() => navigate('/dashboard')} className="min-w-0">
            <BrandLogo
              variant="horizontal"
              className="h-[28px] w-auto max-w-full object-contain object-left sm:h-[30px] md:h-[34px]"
            />
          </button>

          {/* Org branding (doc 12): "MedComm for <org>" */}
          <OrgBrandBadge tone="dark" className="hidden md:flex" />

          {!hideNav && (
            <>
              <div className="hidden h-8 w-px bg-white/20 md:block"></div>

              <nav className="hidden md:flex items-center gap-1">
                <button
                  onClick={() => navigate('/dashboard')}
                  aria-current={activeMainTab === 'my-patients' ? 'page' : undefined}
                  className={`rounded-full px-3.5 py-1.5 text-[15px] font-medium transition-colors ${activeMainTab === 'my-patients'
                    ? 'bg-white/[0.12] text-white'
                    : 'text-white/70 hover:bg-white/[0.06] hover:text-white'
                    }`}
                >
                  {t('nav.myPatients') || 'My Patients'}
                </button>
                {isAdmin && (
                  <button
                    onClick={() => navigate('/admin')}
                    aria-current={activeMainTab === 'admin' ? 'page' : undefined}
                    className={`rounded-full px-3.5 py-1.5 text-[15px] font-medium transition-colors ${activeMainTab === 'admin'
                      ? 'bg-white/[0.12] text-white'
                      : 'text-white/70 hover:bg-white/[0.06] hover:text-white'
                      }`}
                  >
                    {t('nav.admin')}
                  </button>
                )}
              </nav>
            </>
          )}
        </div>

        {/* Right side: Playground, Notifications, Language, Profile */}
        <div className="flex flex-shrink-0 items-center gap-2 sm:gap-3">
          {/* CC-13: Playground is a dev/admin surface — hidden from care managers. */}
          {!hideNav && !isCareManager(resolvedUserRole) && (
            <button
              type="button"
              onClick={() => navigate('/playground')}
              className={`hidden lg:inline-flex h-10 items-center rounded-full border px-4 text-sm font-semibold transition-colors ${isPlaygroundActive
                ? 'border-[#F27F68] bg-[#F27F68] text-[#1f2b37]'
                : 'border-white/20 bg-white/[0.08] text-white hover:bg-white/[0.16]'
                }`}
            >
              {t('nav.playground')}
            </button>
          )}
          <LanguageMenu />
          {/* Signed-out screens (login) pass hideNav: no alerts or account menu there. */}
          {!hideNav && (
          <div className="relative">
            <button
              onClick={() => setShowNotifications((prev) => !prev)}
              className="relative flex h-10 w-10 items-center justify-center rounded-full border border-white/20 bg-white/[0.08] transition hover:bg-white/[0.16]"
              aria-label="Notifications"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                fill="none"
                viewBox="0 0 24 24"
                strokeWidth={1.5}
                stroke="currentColor"
                className="h-5 w-5 text-white"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M14.857 17.657A2 2 0 1112 19a2 2 0 012.857-1.343z"
                />
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M8.5 9.75a3.5 3.5 0 117 0c0 1.922.28 3.302.76 4.34.416.9 1.223 1.66 2.184 2.098a.75.75 0 01-.317 1.437H5.873a.75.75 0 01-.317-1.437c.961-.439 1.768-1.199 2.184-2.099.48-1.037.76-2.417.76-4.339z"
                />
              </svg>
              {unreadCount > 0 && (
                <span className="absolute -top-1 -right-1 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-[#F27F68] px-1 text-[11px] font-bold text-[#1f2b37] ring-2 ring-[#1f2b37]">
                  {unreadCount}
                </span>
              )}
            </button>

            {showNotifications && (
              // Phones: pinned under the bar with a 16px gutter (anchored to the
              // bell it ran off the left edge). Wider screens: drops from the bell.
              <div className="fixed inset-x-4 top-[72px] z-30 overflow-hidden rounded-2xl border border-[var(--border)] bg-white shadow-[var(--shadow-lg)] sm:absolute sm:inset-x-auto sm:right-0 sm:top-auto sm:mt-2 sm:w-96 sm:max-w-[90vw]">
                <div className="px-4 py-3 border-b border-[var(--border)] flex items-center justify-between">
                  <div>
                    <p className="text-sm font-semibold text-[var(--fg)]">Notifications</p>
                    <p className="text-xs text-[var(--fg-muted)]">
                      Recent updates from patients and care teams
                    </p>
                  </div>
                  {unreadCount > 0 && (
                    <span className="text-xs font-medium text-[var(--brand-primary)]">
                      {unreadCount} new
                    </span>
                  )}
                </div>
                <div className="max-h-80 overflow-y-auto divide-y divide-[var(--border)]">
                  {notifications.map((item) => {
                    const isEscalation = item.type === 'escalation';
                    const isScheduling = item.type === 'scheduling';
                    const isReview = item.type === 'review';
                    const isCareTeamSummaryItem = item.type === 'memory' && item.isCareTeamSummary === true;
                    const isClickable = isEscalation || isScheduling || isCareTeamSummaryItem || isReview;

                    const handleClick = () => {
                      if (isEscalation) {
                        setShowNotifications(false);
                        navigate(escalationDetailPath(item));
                      } else if (isCareTeamSummaryItem) {
                        if (!item.patientId) return;
                        setShowNotifications(false);
                        navigate(patientDetailPath(item.patientId, 'conversations'));
                      } else if (isScheduling) {
                        setShowNotifications(false);
                        navigate('/dashboard');
                      } else if (isReview) {
                        if (item.durableId) {
                          void api.markNotificationRead(item.durableId).catch(() => {});
                          setNotifications((prev) =>
                            prev.map((n) => (n.id === item.id ? { ...n, read: true } : n))
                          );
                        }
                        if (!item.reviewLink) return;
                        setShowNotifications(false);
                        navigate(item.reviewLink);
                      }
                    };

                    const getBgColor = () => {
                      if (isEscalation) return 'bg-red-50/30';
                      if (isScheduling) return 'bg-blue-50/30';
                      if (isCareTeamSummaryItem) return 'bg-amber-50/30';
                      if (isReview) return 'bg-sky-50/30';
                      return '';
                    };

                    const getDotColor = () => {
                      if (isEscalation) return 'bg-red-500';
                      if (isScheduling) return 'bg-blue-500';
                      if (isCareTeamSummaryItem) return 'bg-amber-500';
                      if (isReview) return 'bg-[#4E7BA6]';
                      return 'bg-[var(--brand-primary)]';
                    };

                    const getTitleColor = () => {
                      if (isEscalation) return 'text-red-700';
                      if (isScheduling) return 'text-blue-700';
                      if (isCareTeamSummaryItem) return 'text-amber-700';
                      if (isReview) return 'text-[#4E7BA6]';
                      return 'text-[var(--fg)]';
                    };

                    return (
                      <div
                        key={item.id}
                        className={`px-4 py-3 hover:bg-gray-50 ${isClickable ? 'cursor-pointer' : ''} ${getBgColor()}`}
                        onClick={handleClick}
                        role={isClickable ? 'button' : undefined}
                        tabIndex={isClickable ? 0 : undefined}
                        onKeyDown={isClickable ? (e) => { if (e.key === 'Enter') handleClick(); } : undefined}
                      >
                        <div className="flex items-start gap-3">
                          <div className={`mt-0.5 h-2 w-2 rounded-full opacity-75 ${getDotColor()}`} />
                          <div className="flex-1">
                            <p className={`text-sm font-semibold ${getTitleColor()}`}>
                              {item.title}
                            </p>
                            <p className="text-sm text-[var(--fg-muted)] leading-relaxed">
                              {item.description}
                            </p>
                            <p className="text-xs text-[var(--fg-muted)] mt-1">{item.time}</p>
                          </div>
                          {isClickable && (
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4 text-red-400 mt-1">
                              <path strokeLinecap="round" strokeLinejoin="round" d="M8.25 4.5l7.5 7.5-7.5 7.5" />
                            </svg>
                          )}
                        </div>
                      </div>
                    );
                  })}
                  {notifications.length === 0 && (
                    <div className="px-4 py-6 text-center text-sm text-[var(--fg-muted)]">
                      You are all caught up.
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
          )}
          {!hideNav && <ProfileMenu />}
        </div>
      </div>
    </div>
  );
}
