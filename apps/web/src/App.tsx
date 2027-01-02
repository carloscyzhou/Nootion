import { lazy, Suspense, type ComponentType } from "react";
import { Navigate, Route, Routes, useLocation, type Location } from "react-router-dom";
import { t } from "@nootion/shared";
import { useSession } from "./lib/session";
import { AppShell } from "./components/AppShell";
import { ErrorBoundary, isChunkLoadError } from "./components/ErrorBoundary";
import { TabPanes } from "./components/TabPanes";
import { domainSiteToken } from "./lib/site";

const CHUNK_RELOAD_KEY = "nootion:chunk-reload";

function lazyNamed<T extends Record<string, unknown>, K extends keyof T>(loader: () => Promise<T>, key: K) {
  return lazy(() =>
    loader()
      .then((m) => ({ default: m[key] as ComponentType }))
      .catch((err: unknown) => {
        if (isChunkLoadError(err) && typeof window !== "undefined") {
          try {
            const last = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) || "0");
            if (!last || Date.now() - last > 15_000) {
              sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
              window.location.reload();
              return new Promise<{ default: ComponentType }>(() => {});
            }
          } catch {
            // sessionStorage unavailable; fall through to ErrorBoundary.
          }
        }
        throw err;
      }),
  );
}

const SetupPage = lazyNamed(() => import("./pages/SetupPage"), "SetupPage");
const ForgotPasswordPage = lazyNamed(() => import("./pages/PasswordPages"), "ForgotPasswordPage");
const ResetPasswordPage = lazyNamed(() => import("./pages/PasswordPages"), "ResetPasswordPage");
const LoginPage = lazyNamed(() => import("./pages/LoginPage"), "LoginPage");
const InvitePage = lazyNamed(() => import("./pages/InvitePage"), "InvitePage");
const GuestHomePage = lazyNamed(() => import("./pages/HomePage"), "GuestHomePage");
const HomePage = lazyNamed(() => import("./pages/HomePage"), "HomePage");
const AdminPage = lazyNamed(() => import("./pages/AdminPage"), "AdminPage");
const SetupAssistantPage = lazyNamed(() => import("./pages/SetupAssistant"), "SetupAssistantPage");
const PagePage = lazyNamed(() => import("./pages/PagePage"), "PagePage");
const WorkspacePage = lazyNamed(() => import("./pages/WorkspacePage"), "WorkspacePage");
const TrashPage = lazyNamed(() => import("./pages/TrashPage"), "TrashPage");
const RemindersPage = lazyNamed(() => import("./pages/RemindersPage"), "RemindersPage");
const CapturePage = lazyNamed(() => import("./components/QuickCapture"), "CapturePage");
const PublicPage = lazyNamed(() => import("./pages/PublicPage"), "PublicPage");
const AccountPage = lazyNamed(() => import("./pages/AccountPage"), "AccountPage");
const OauthAuthorizePage = lazyNamed(() => import("./pages/OauthAuthorizePage"), "OauthAuthorizePage");
const PublicFormPage = lazyNamed(() => import("./pages/PublicFormPage"), "PublicFormPage");
const DatabaseFormPage = lazyNamed(() => import("./pages/DatabaseFormPage"), "DatabaseFormPage");
const LibraryPage = lazyNamed(() => import("./pages/LibraryPage"), "LibraryPage");
const SyncPage = lazyNamed(() => import("./pages/SyncPage"), "SyncPage");
const TasksPage = lazyNamed(() => import("./tasks/TasksPage"), "TasksPage");
const AgentsPage = lazyNamed(() => import("./agents/AgentsPage"), "AgentsPage");
const ConnectorCallbackPage = lazyNamed(() => import("./agents/ConnectorsDialog"), "ConnectorCallbackPage");
const WidgetPage = lazyNamed(() => import("./pages/WidgetPage"), "WidgetPage");
const GraphPage = lazyNamed(() => import("./pages/GraphPage"), "GraphPage");

function RouteFallback() {
  return <div className="flex h-full min-h-48 items-center justify-center text-sm text-muted-foreground">{t("common.loading")}</div>;
}

export function App() {
  const location = useLocation();
  // Public links work for everyone, signed in or not.
  // So are forms opened from their public link.
  if (location.pathname.startsWith("/f/")) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route path="/f/:token" element={<PublicFormPage />} />
        </Routes>
      </Suspense>
    );
  }
  // And the public forms of databases.
  if (location.pathname.startsWith("/form/")) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route path="/form/:token" element={<DatabaseFormPage />} />
        </Routes>
      </Suspense>
    );
  }
  // A mini-site on a domain of its own: that domain only shows the site.
  if (domainSiteToken() && !location.pathname.startsWith("/p/")) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route path="/" element={<PublicPage />} />
          <Route path="/:pageId" element={<PublicPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    );
  }
  if (location.pathname.startsWith("/p/")) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route path="/p/:token" element={<PublicPage />} />
          <Route path="/p/:token/:pageId" element={<PublicPage />} />
        </Routes>
      </Suspense>
    );
  }
  return <PrivateApp />;
}

function PrivateApp() {
  const { user, needsSetup, loading } = useSession();
  const location = useLocation();
  if (loading) return <div className="flex h-full items-center justify-center text-sm text-neutral-500">{t("common.loading")}</div>;

  if (needsSetup) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route path="/setup" element={<SetupPage />} />
          <Route path="*" element={<Navigate to="/setup" replace />} />
        </Routes>
      </Suspense>
    );
  }

  // Back from signing in to a service for the agents; the page sends to the login itself where one is needed.
  if (location.pathname === "/connectors/callback") {
    return (
      <Suspense fallback={<RouteFallback />}>
        <ConnectorCallbackPage />
      </Suspense>
    );
  }

  if (!user) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/invite/:token" element={<InvitePage />} />
          <Route path="/forgot" element={<ForgotPasswordPage />} />
          <Route path="/reset/:token" element={<ResetPasswordPage />} />
          <Route path="*" element={<Navigate to="/login" replace state={{ from: location.pathname + location.search }} />} />
        </Routes>
      </Suspense>
    );
  }

  return (
    <Suspense fallback={<RouteFallback />}>
      <Routes>
        <Route path="/oauth/authorize" element={<OauthAuthorizePage />} />
        {/* The setup assistant takes the whole screen, without the sidebar. */}
        {user.role === "admin" && <Route path="/admin/setup" element={<SetupAssistantPage />} />}
        {/* The desktop app's menu bar view, alone in its small window. */}
        <Route path="/widget" element={<WidgetPage />} />
        <Route
          path="*"
          element={
            <AppShell>
              <TabPanes routes={ShellRoutes} />
            </AppShell>
          }
        />
      </Routes>
    </Suspense>
  );
}

/** The pages shown beside the sidebar, at the place of a tab. */
function ShellRoutes({ location }: { location: Location }) {
  const { user } = useSession();
  const routeKey = `${location.pathname}${location.search}`;
  return (
    <ErrorBoundary scope="route" resetKey={routeKey}>
      <Suspense fallback={<RouteFallback />}>
        <Routes location={location}>
          <Route index element={user?.role === "guest" ? <GuestHomePage /> : <HomePage />} />
          <Route path="/page/:id" element={<PagePage />} />
          <Route path="/workspace/:id" element={<WorkspacePage />} />
          <Route path="/trash" element={<TrashPage />} />
          <Route path="/pages" element={<LibraryPage />} />
          <Route path="/graph" element={<GraphPage />} />
          <Route path="/reminders" element={<RemindersPage />} />
          <Route path="/tasks" element={<TasksPage />} />
          <Route path="/agents/*" element={<AgentsPage />} />
          <Route path="/capture" element={<CapturePage />} />
          <Route path="/account" element={<AccountPage />} />
          <Route path="/sync" element={<SyncPage />} />
          {user?.role === "admin" && <Route path="/admin/:section?" element={<AdminPage />} />}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </ErrorBoundary>
  );
}
