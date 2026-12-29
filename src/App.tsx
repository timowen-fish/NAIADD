import { syncSnapshotIfNeeded, restoreSnapshotFromHelper } from "./services/snapshotService";
import { useEffect, useRef, useState } from "react";
import { onAuthStateChanged, type User } from "firebase/auth";
import AppRouteRenderer from "./app/AppRouteRenderer";
import type { AppRouteId } from "./app/routes";
import AppShell from "./components/layout/AppShell";
import NavigationLoadingOverlay from "./components/layout/NavigationLoadingOverlay";
import LoginScreen from "./components/LoginScreen";
import {
  loginWithEmailPassword,
  logout,
  requestPasswordReset,
  tryStoredWorkstationLogin,
} from "./services/authService";
import { ensureUserProfile } from "./services/userService";
import {
  loadWorkstationProfile,
  saveWorkstationProfile,
  synchronizeUserState,
} from "./services/userSyncService";
import {
  initializeSurveyStorage, flushLocalSurveyStorage, flushSurveyStateBackup,
  hasUnsavedSurveyStorage, SURVEY_STORAGE_FAILED_EVENT,
} from "./services/surveySessionService";
import { syncSubmissionDelivery } from "./services/submissionService";
import { initializeVadmaTheme } from "./theme/themeService";
import type { UserProfile } from "./types/user";
import { auth, authPersistenceReady } from "./firebase";
import "./styles/VADMATheme.css";
import "./App.css";

initializeVadmaTheme();

const APP_ROUTE_EVENT = "naiadd-app-route";
const OFFLINE_HELPER_UPDATE_URL =
  "http://127.0.0.1:43128/update-app";

function isLocalHelperApp(): boolean {
  return (
    window.location.hostname === "127.0.0.1" ||
    window.location.hostname === "localhost"
  );
}

async function requestImmediateOfflineAppSync(): Promise<void> {
  if (import.meta.env.DEV || !navigator.onLine) return;

  try {
    await fetch(OFFLINE_HELPER_UPDATE_URL, {
      method: "POST",
      cache: "no-store",
    });
  } catch {
    // No NAIADD helper is installed/running on this device.
  }
}

function getFriendlyAuthError(error: unknown): string {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String(error.code)
      : "";

  switch (code) {
    case "auth/invalid-credential":
    case "auth/wrong-password":
    case "auth/user-not-found":
      return "The email or password is incorrect.";
    case "auth/invalid-email":
      return "Enter a valid email address.";
    case "auth/too-many-requests":
      return "Too many attempts. Please wait and try again.";
    case "auth/network-request-failed":
      return "A network error occurred. Check your connection and try again.";
    case "permission-denied":
      return "Firestore denied access to the user profile.";
    case "naiadd/survey-storage":
      return "Survey storage could not be initialized. Do not clear browser storage; check the Offline Helper or contact NAIADD support.";
    default:
      return "Unable to complete the request. Please try again.";
  }
}

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [surveyStorageFailed, setSurveyStorageFailed] = useState(false);

  useEffect(() => {
    const warn = () => setSurveyStorageFailed(true);
    window.addEventListener(SURVEY_STORAGE_FAILED_EVENT, warn);
    return () => window.removeEventListener(SURVEY_STORAGE_FAILED_EVENT, warn);
  }, []);

  useEffect(() => {
    if (!userProfile) return;
    const retry = async () => {
      // The helper can start after the browser. Re-establish its workstation
      // profile before replaying the durable local backup outbox.
      const archived = await flushSurveyStateBackup(userProfile.uid);
      if (!archived && auth.currentUser?.uid === userProfile.uid) {
        await saveWorkstationProfile(userProfile);
        await flushSurveyStateBackup(userProfile.uid);
      }
    };
    const request = () => { void retry().catch(console.warn); };
    const warnBeforeClose = (event: BeforeUnloadEvent) => {
      if (!hasUnsavedSurveyStorage(userProfile.uid)) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeClose);
    window.addEventListener("focus", request);
    window.addEventListener("online", request);
    const timer = window.setInterval(request, 30_000);
    return () => {
      window.removeEventListener("beforeunload", warnBeforeClose);
      window.removeEventListener("focus", request);
      window.removeEventListener("online", request);
      window.clearInterval(timer);
    };
  }, [userProfile]);
  useEffect(() => {
    if (!userProfile?.active) return;
    const profile = userProfile;
    const retry = () => { void syncSubmissionDelivery(profile).catch(console.warn); };
    retry();
    window.addEventListener("online", retry);
    window.addEventListener("focus", retry);
    const timer = window.setInterval(retry, 30_000);
    return () => {
      window.removeEventListener("online", retry);
      window.removeEventListener("focus", retry);
      window.clearInterval(timer);
    };
  }, [userProfile]);

  const [activeSection, setActiveSection] =
    useState<AppRouteId>("dashboard");
  const [pendingSection, setPendingSection] =
    useState<AppRouteId | null>(null);
  const [isNavigating, setIsNavigating] = useState(false);
  const navigationTimerRef = useRef<number | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [offlineWorkstationSession, setOfflineWorkstationSession] = useState(false);

  useEffect(() => {
    let lastRequestedAt = 0;

    const requestSync = () => {
      if (!navigator.onLine) return;

      const now = Date.now();
      if (now - lastRequestedAt < 300_000) return;

      lastRequestedAt = now;
      void requestImmediateOfflineAppSync();
    };

    requestSync();
    window.addEventListener("online", requestSync);
    window.addEventListener("focus", requestSync);
    const interval = window.setInterval(requestSync, 300_000);

    return () => {
      window.removeEventListener("online", requestSync);
      window.removeEventListener("focus", requestSync);
      window.clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    if (!userProfile?.active) return;
    let lastHelperCheck=0;
    let lastServerCheck=Date.now(); // login already runs synchronizeUserState
    const refresh = (reconnected=false) => {
      const now=Date.now();
      if(!reconnected && now-lastHelperCheck<15_000)return;
      lastHelperCheck=now;
      void (async()=>{
        await restoreSnapshotFromHelper();
        if(navigator.onLine && auth.currentUser?.uid===userProfile.uid && (reconnected || now-lastServerCheck>=180_000)){
          lastServerCheck=now;
          await syncSnapshotIfNeeded();
        }
      })().catch(error=>console.warn("Production refresh deferred:",error));
    };
    const online=()=>refresh(true);
    const focus=()=>refresh(false);
    window.addEventListener("online",online);
    window.addEventListener("focus",focus);
    return ()=>{window.removeEventListener("online",online);window.removeEventListener("focus",focus);};
  },[userProfile]);

  useEffect(() => {
    let unsubscribe: (() => void) | null = null;
    let cancelled = false;

    async function restoreWorkstationProfile(): Promise<boolean> {
      if (!isLocalHelperApp()) {
        return false;
      }

      const profile = await loadWorkstationProfile();

      if (!profile || !profile.active || (auth.currentUser && auth.currentUser.uid !== profile.uid)) {
        return false;
      }

      await initializeSurveyStorage(profile.uid);
      if (!cancelled) {
        setSurveyStorageFailed(false);
        setUser(null);
        setUserProfile(profile);
        setOfflineWorkstationSession(true);
        setError("");
        void synchronizeUserState(profile);
      }

      return true;
    }

    void authPersistenceReady
      .then(() => {
        if (cancelled) return;

        unsubscribe = onAuthStateChanged(auth, async (nextUser) => {
          setUser(nextUser);
          setUserProfile(null);
          setOfflineWorkstationSession(false);
          setError("");

          if (nextUser) {
            try {
              const profile = await ensureUserProfile(nextUser);
              if (cancelled || auth.currentUser?.uid !== profile.uid) return;
              await saveWorkstationProfile(profile);
              await initializeSurveyStorage(profile.uid);

              if (!cancelled && auth.currentUser?.uid === profile.uid) {
                setSurveyStorageFailed(false);
                setUserProfile(profile);
                void synchronizeUserState(profile);
              }
            } catch (profileError) {
              try {
                const restored = await restoreWorkstationProfile();

                if (!restored && !cancelled) {
                  setError(getFriendlyAuthError(profileError));
                }
              } catch {
                if (!cancelled) {
                  setError(getFriendlyAuthError(profileError));
                }
              }
            }
          } else {
            if (navigator.onLine) {
              const autoLoginResult =
                await tryStoredWorkstationLogin();

              if (autoLoginResult === "success") {
                return;
              }

              if (autoLoginResult === "invalid" && !cancelled) {
                setMessage(
                  "Your saved workstation sign-in needs to be refreshed. Sign in once to reconnect this workstation.",
                );
              }

              if (
                autoLoginResult === "unavailable" &&
                isLocalHelperApp()
              ) {
                try {
                  await restoreWorkstationProfile();
                } catch {
                  // Normal login remains available.
                }
              }
            } else if (isLocalHelperApp()) {
              try {
                await restoreWorkstationProfile();
              } catch {
                // No durable workstation profile is available.
              }
            }
          }

          if (!cancelled) {
            setAuthReady(true);
          }
        });
      })
      .catch(async (persistenceError) => {
        console.error(
          "Unable to initialize persistent authentication.",
          persistenceError,
        );

        try {
          const restored = await restoreWorkstationProfile();

          if (!restored && !cancelled) {
            setError(
              "Unable to initialize persistent sign-in. Refresh the application and try again.",
            );
          }
        } catch {
          if (!cancelled) {
            setError(
              "Unable to initialize persistent sign-in. Refresh the application and try again.",
            );
          }
        }

        if (!cancelled) {
          setAuthReady(true);
        }
      });

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    if (!offlineWorkstationSession || !isLocalHelperApp()) {
      return;
    }

    let cancelled = false;
    let reconnecting = false;

    async function upgradeToOnlineSession() {
      if (
        cancelled ||
        reconnecting ||
        !navigator.onLine ||
        auth.currentUser
      ) {
        return;
      }

      reconnecting = true;
      try {
        const result = await tryStoredWorkstationLogin();

        if (result === "invalid" && !cancelled) {
          setMessage(
            "Your saved workstation sign-in needs to be refreshed. Sign in once to reconnect this workstation.",
          );
        }
      } finally {
        reconnecting = false;
      }
    }

    const handleOnline = () => {
      void upgradeToOnlineSession();
    };

    window.addEventListener("online", handleOnline);

    if (navigator.onLine) {
      void upgradeToOnlineSession();
    }

    return () => {
      cancelled = true;
      window.removeEventListener("online", handleOnline);
    };
  }, [offlineWorkstationSession]);

  useEffect(() => {
    const handleRoute = (event: Event) => {
      const detail = (event as CustomEvent<{ routeId?: AppRouteId }>).detail;
      if (detail?.routeId) {
        handleSectionChange(detail.routeId);
      }
    };

    window.addEventListener(APP_ROUTE_EVENT, handleRoute);
    return () => window.removeEventListener(APP_ROUTE_EVENT, handleRoute);
  });

  useEffect(() => {
    if (!isNavigating || pendingSection !== activeSection) {
      return;
    }

    const animationFrame = window.requestAnimationFrame(() => {
      navigationTimerRef.current = window.setTimeout(() => {
        setIsNavigating(false);
        setPendingSection(null);
        navigationTimerRef.current = null;
      }, 120);
    });

    return () => {
      window.cancelAnimationFrame(animationFrame);

      if (navigationTimerRef.current !== null) {
        window.clearTimeout(navigationTimerRef.current);
        navigationTimerRef.current = null;
      }
    };
  }, [activeSection, isNavigating, pendingSection]);

  useEffect(
    () => () => {
      if (navigationTimerRef.current !== null) {
        window.clearTimeout(navigationTimerRef.current);
      }
    },
    [],
  );

  function handleSectionChange(nextSection: AppRouteId) {
    if (nextSection === activeSection || isNavigating) {
      return;
    }

    setPendingSection(nextSection);
    setIsNavigating(true);

    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        setActiveSection(nextSection);
      });
    });
  }

  async function handleLogin(email: string, password: string) {
    setWorking(true);
    setError("");
    setMessage("");

    try {
      await loginWithEmailPassword(email, password);
    } catch (loginError) {
      setError(getFriendlyAuthError(loginError));
    } finally {
      setWorking(false);
    }
  }

  async function handlePasswordReset(email: string) {
    setError("");
    setMessage("");

    if (!email) {
      setError("Enter your email address before requesting a reset.");
      return;
    }

    setWorking(true);

    try {
      await requestPasswordReset(email);
      setMessage("Password reset instructions have been sent.");
    } catch (resetError) {
      setError(getFriendlyAuthError(resetError));
    } finally {
      setWorking(false);
    }
  }

  async function handleLogout() {
    setWorking(true);
    setError("");

    try {
      if (userProfile) {
        try { await flushLocalSurveyStorage(userProfile.uid); }
        catch {
          if (!window.confirm("Survey storage could not be verified. Save a survey JSON file before signing out. Sign out anyway?")) return;
        }
      }
      if (!offlineWorkstationSession) {
        await logout();
      }

      setUser(null);
      setOfflineWorkstationSession(false);
      setUserProfile(null);
      setActiveSection("dashboard");
      setPendingSection(null);
      setIsNavigating(false);
    } catch {
      setError("Unable to sign out. Please try again.");
    } finally {
      setWorking(false);
    }
  }

  if (!authReady) {
    return <div className="app-loading">Loading application…</div>;
  }

  if (!user && !offlineWorkstationSession) {
    return (
      <LoginScreen
        loading={working}
        error={error}
        message={message}
        onEmailPasswordLogin={handleLogin}
        onPasswordReset={handlePasswordReset}
      />
    );
  }

  if (!userProfile) {
    return (
      <div className="app-loading">
        {error || "Loading user profile…"}
      </div>
    );
  }

  if (!userProfile.active) {
    return (
      <div className="app-loading">
        This account is inactive. Contact the NAIADD Administrator.
      </div>
    );
  }

  return (
    <>
      {surveyStorageFailed && (
        <div role="alert" style={{ background: "#8c1e25", color: "#fff", padding: "12px 18px", fontWeight: 600 }}>
          Survey storage could not be verified. Keep this page open and use Save Survey Locally to download a JSON copy before leaving.
        </div>
      )}
      <AppShell
        profile={userProfile}
        email={user?.email ?? userProfile.email}
        activeSection={pendingSection ?? activeSection}
        onSectionChange={handleSectionChange}
        onLogout={handleLogout}
        loggingOut={working}
      >
        <AppRouteRenderer
          routeId={activeSection}
          profile={userProfile}
        />
      </AppShell>

      <NavigationLoadingOverlay visible={isNavigating} />
    </>
  );
}
