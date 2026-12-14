import {
  Download,
  FileUp,
  FolderOpen,
  GitBranch,
  LogOut,
  Moon,
  PlusCircle,
  RotateCcw,
  Save,
  Search,
  ShieldCheck,
  Sun,
  Undo2,
  User,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClientAppConfig } from "../../shared/appConfigTypes";
import {
  buildBlockingIssueSummary,
  buildDimensionNavItems,
  filterDimensionNavItems,
  resolveActiveDimensionId,
  getValidationErrors,
  type DimensionNavItem,
  getExportAvailability,
} from "../ui/viewModel";
import { fetchChangeRequestOverview, fetchPendingCountsByDimension, updateCurrentProjectVersion, validateProject } from "../api/client";
import { useProjectStore } from "../state/useProjectStore";
import { useAuth } from "../auth/useAuth";
import { useTheme } from "../hooks/useTheme";
import { Dashboard } from "./Dashboard";
import { DimensionWorkspace } from "./DimensionWorkspace";
import {
  CreateProjectModal,
  ExportModal,
  ImportModal,
  OpenProjectModal,
  SaveAsModal,
} from "./ImportExportModals";
import { AdminPanel } from "./AdminPanel";
import { ConfigEditor } from "./ConfigEditor";
import { EnvironmentPanel } from "./EnvironmentPanel";
import { UserManagementPanel } from "./UserManagementPanel";
import { ValidationDashboard } from "./ValidationDashboard";
import { ReportingDashboard } from "./ReportingDashboard";
import { AIInsightsPanel } from "./AIInsightsPanel";
import { AuditLogViewer } from "./AuditLogViewer";
import { ChangeRequestsPanel } from "./ChangeRequestsPanel";
import { ProjectQueryPanel } from "./ProjectQueryPanel";
import type { ProjectQueryTarget } from "../../shared/projectQuery";
import { ToastProvider } from "./Toast";
import { DimensionTreeNav } from "./DimensionTreeNav";
import { ActionButton, IconButton, StatusBadge, ToolbarGroup } from "./ui";

const PROJECT_OVERVIEW_VALUE = "__project_overview__";
const ADMIN_VALUE = "__admin__";
const CONFIG_EDITOR_VALUE = "__config_editor__";
const VALIDATION_DASHBOARD_VALUE = "__validation_dashboard__";
const REPORTING_VALUE = "__reporting__";
const AI_INSIGHTS_VALUE = "__ai_insights__";
const AUDIT_LOG_VALUE = "__audit_log__";
const CHAT_VALUE = "__chat__";
const ENVIRONMENTS_VALUE = "__environments__";
const USERS_VALUE = "__users__";
const CHANGE_REQUESTS_VALUE = "__change_requests__";

function mobileNavLabel(item: DimensionNavItem) {
  if (item.issueSummary.errors > 0)
    return `${item.label} - ${item.issueSummary.errors} blocking errors`;
  return `${item.label} - No blockers`;
}

export function AppShell({
  appConfig,
  configError = null,
}: {
  appConfig: ClientAppConfig;
  configError?: string | null;
}) {
  const store = useProjectStore();
  const { user, authEnabled, logout } = useAuth();
  const { theme, toggle: toggleTheme } = useTheme();
  const [activeWorkspace, setActiveWorkspace] = useState<string | null>(null);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const userMenuRef = useRef<HTMLDivElement | null>(null);
  const [pendingCounts, setPendingCounts] = useState<Record<string, number>>({});
  /** Admin: submitted requests awaiting review. Developer: changes in their open draft. */
  const [changeRequestBadge, setChangeRequestBadge] = useState(0);

  const refreshPendingCounts = useCallback(async () => {
    if (!store.selectedProjectId) {
      setPendingCounts({});
      setChangeRequestBadge(0);
      return;
    }
    try {
      const counts = await fetchPendingCountsByDimension(store.selectedProjectId);
      setPendingCounts(counts);
    } catch {
      setPendingCounts({});
    }
    try {
      const overview = await fetchChangeRequestOverview(store.selectedProjectId);
      setChangeRequestBadge(overview.role === "admin" ? overview.awaitingReview : overview.draft?.pendingItemCount ?? 0);
    } catch {
      setChangeRequestBadge(0);
    }
  }, [store.selectedProjectId]);

  useEffect(() => {
    void refreshPendingCounts();
  }, [refreshPendingCounts, store.selectedProjectId]);

  useEffect(() => {
    if (!userMenuOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (userMenuRef.current && !userMenuRef.current.contains(e.target as Node)) {
        setUserMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setUserMenuOpen(false);
    };
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [userMenuOpen]);
  const [pendingEntityFocus, setPendingEntityFocus] = useState<{
    dimensionId: string;
    entityId: string;
    kind: "member" | "relationship";
  } | null>(null);
  const [focusMember, setFocusMember] = useState<{
    dimensionId: string;
    memberKey: string;
  } | null>(null);
  const [navSearch, setNavSearch] = useState("");
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const [openProjectOpen, setOpenProjectOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [saveAsOpen, setSaveAsOpen] = useState(false);
  const [status, setStatus] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [queryTarget, setQueryTarget] = useState<ProjectQueryTarget | null>(null);
  const toolbar = appConfig.ui.toolbar;
  const dimensionDisplayConfig = appConfig.dimensions.display;
  const selectedProject =
    store.projects.find((project) => project.id === store.selectedProjectId) ??
    null;
  const issueSummary = buildBlockingIssueSummary(store.issues);
  const exportAvailability = getExportAvailability({
    projectId: store.selectedProjectId,
    exportConfig: appConfig.export,
    issues: store.issues,
    blockedSeverities: appConfig.validation.exportBlockedBySeverities,
  });
  const dimensionNavItems = useMemo(
    () =>
      buildDimensionNavItems(
        store.dimensions,
        store.issues,
        dimensionDisplayConfig,
        appConfig.validation.exportBlockedBySeverities,
      ),
    [
      appConfig.validation.exportBlockedBySeverities,
      dimensionDisplayConfig,
      store.dimensions,
      store.issues,
    ],
  );

  const resolvedActiveDimensionId =
    activeWorkspace === PROJECT_OVERVIEW_VALUE
      ? null
      : resolveActiveDimensionId(activeWorkspace, store.dimensions);

  const filteredDimensionNavItems = useMemo(
    () => filterDimensionNavItems(dimensionNavItems, navSearch),
    [dimensionNavItems, navSearch],
  );

  const activeDimension = useMemo(
    () =>
      store.dimensions.find(
        (dimension) => dimension.id === resolvedActiveDimensionId,
      ) ?? null,
    [resolvedActiveDimensionId, store.dimensions],
  );

  const showProjectOverview =
    activeWorkspace === PROJECT_OVERVIEW_VALUE ||
    !activeDimension ||
    !store.selectedProjectId;

  // Navigate to a dimension's Members tab and focus a specific member.
  const navigateToDimension = (dimensionId: string, memberKey?: string) => {
    setActiveWorkspace(dimensionId);
    setFocusMember(memberKey ? { dimensionId, memberKey } : null);
  };

  async function runValidation() {
    if (!store.selectedProjectId) return;
    setStatus("Validating metadata...");
    const result = await validateProject(
      store.selectedProjectId,
      appConfig.validation.duplicateMemberSeverity,
    );
    const errorCount = getValidationErrors(result.issues).length;
    setStatus(
      `${errorCount} validation error${errorCount === 1 ? "" : "s"} found`,
    );
    await store.refresh(store.selectedProjectId);
  }

  async function saveProject() {
    if (!store.selectedProjectId || isSaving) return;
    setIsSaving(true);
    setStatus("Saving project...");
    try {
      const result = await updateCurrentProjectVersion(store.selectedProjectId, {});
      setStatus(result.message);
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Save failed");
    } finally {
      setIsSaving(false);
    }
  }

  function clearSession() {
    store.clearProject();
    setActiveWorkspace(PROJECT_OVERVIEW_VALUE);
    setStatus("");
  }

  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => {
      setStatus("");
    }, 3500);
    return () => clearTimeout(timer);
  }, [status]);

  return (
    <ToastProvider>
      <div className="app-shell notion-workbench">
        <header className="toolbar global-toolbar">
          <button
            type="button"
            className="brand global-brand"
            onClick={() => setActiveWorkspace(PROJECT_OVERVIEW_VALUE)}
            title="Back to Project Overview"
            aria-label="Back to Project Overview"
          >
            <img
              src="/sr-logo.svg"
              alt="SR"
              className="app-logo"
              width="24"
              height="24"
            />
            <span className="brand-wordmark">
              {appConfig.application.productName}
            </span>
          </button>

          <label className="mobile-nav">
            <span>Workspace</span>
            <select
              aria-label="Mobile workspace navigation"
              value={
                showProjectOverview
                  ? PROJECT_OVERVIEW_VALUE
                  : (activeDimension?.id ?? PROJECT_OVERVIEW_VALUE)
              }
              onChange={(event) =>
                setActiveWorkspace(
                  event.currentTarget.value === PROJECT_OVERVIEW_VALUE
                    ? PROJECT_OVERVIEW_VALUE
                    : event.currentTarget.value,
                )
              }
            >
              <option value={PROJECT_OVERVIEW_VALUE}>Project overview</option>
              {dimensionNavItems.map((item) => (
                <option key={item.id} value={item.id}>
                  {mobileNavLabel(item)}
                </option>
              ))}
            </select>
          </label>

          <ToolbarGroup className="toolbar-actions">
            <ActionButton
              onClick={() => setCreateProjectOpen(true)}
            >
              <PlusCircle size={16} /> New Project
            </ActionButton>
            <ActionButton onClick={() => setOpenProjectOpen(true)}>
              <FolderOpen size={16} /> Open Project
            </ActionButton>
            {toolbar.showImport && (
              <ActionButton onClick={() => setImportOpen(true)}>
                <FileUp size={16} /> Seed from file
              </ActionButton>
            )}
            {toolbar.showValidate && (
              <ActionButton
                title={
                  store.selectedProjectId
                    ? "Validate metadata"
                    : "Create or open a project before validating"
                }
                disabled={!store.selectedProjectId}
                onClick={runValidation}
              >
                <ShieldCheck size={16} /> Validate
              </ActionButton>
            )}
            {toolbar.showExport && (
              <ActionButton
                disabled={exportAvailability.disabled}
                title={exportAvailability.title}
                onClick={() => setExportOpen(true)}
              >
                <Download size={16} /> Export
              </ActionButton>
            )}
            {toolbar.showSave && (
              <ActionButton
                disabled={!store.selectedProjectId || isSaving}
                title={
                  store.selectedProjectId
                    ? "Save project snapshot"
                    : "No project open"
                }
                onClick={() => void saveProject()}
              >
                <Save size={16} /> Save
              </ActionButton>
            )}
            {toolbar.showSave && (
              <ActionButton
                disabled={!store.selectedProjectId}
                title={
                  store.selectedProjectId
                    ? "Save project with a custom name"
                    : "No project open"
                }
                onClick={() => setSaveAsOpen(true)}
              >
                <Save size={16} /> Save As
              </ActionButton>
            )}
            <ActionButton
              disabled={!store.selectedProjectId}
              title="Clear session and close current project"
              onClick={clearSession}
            >
              <LogOut size={16} /> Clear Session
            </ActionButton>
            {toolbar.showUndoRedo && (
              <ActionButton disabled title="Undo" aria-label="Undo">
                <Undo2 size={16} />
              </ActionButton>
            )}
            {toolbar.showUndoRedo && (
              <ActionButton disabled title="Redo" aria-label="Redo">
                <RotateCcw size={16} />
              </ActionButton>
            )}
            <IconButton
              title={
                theme === "dark"
                  ? "Switch to light mode"
                  : "Switch to dark mode"
              }
              aria-label={
                theme === "dark"
                  ? "Switch to light mode"
                  : "Switch to dark mode"
              }
              onClick={toggleTheme}
            >
              {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
            </IconButton>
          </ToolbarGroup>

          {authEnabled && user && (
            <div className="user-profile-anchor" ref={userMenuRef}>
              <button
                type="button"
                className={`user-avatar-btn ${userMenuOpen ? "active" : ""}`}
                onClick={() => setUserMenuOpen((prev) => !prev)}
                title={`Profile: ${user.displayName || user.email} (${user.role})`}
                aria-label="Open user profile menu"
                aria-expanded={userMenuOpen}
              >
                <div className={`user-avatar-circle ${user.role === "admin" ? "admin" : "developer"}`}>
                  <User size={16} />
                </div>
                <span className="user-avatar-dot" />
              </button>

              {userMenuOpen && (
                <div className="user-profile-popover" role="dialog" aria-label="User Profile">
                  <div className="user-popover-header">
                    <div className={`user-popover-avatar-large ${user.role === "admin" ? "admin" : "developer"}`}>
                      <User size={22} />
                    </div>
                    <div className="user-popover-info">
                      <strong className="user-popover-name">{user.displayName || "User"}</strong>
                      <span className="user-popover-email">{user.email}</span>
                    </div>
                  </div>

                  <div className="user-popover-role-row">
                    <span className="user-popover-role-label">System Role</span>
                    <span className={`user-popover-role-badge ${user.role === "admin" ? "admin" : "developer"}`}>
                      {user.role === "admin" ? "Administrator (approver)" : "Developer (changes need approval)"}
                    </span>
                  </div>

                  {user.role === "admin" && (
                    <div className="user-popover-admin-links">
                      <button
                        type="button"
                        className="user-popover-link-item"
                        onClick={() => {
                          setActiveWorkspace(USERS_VALUE);
                          setUserMenuOpen(false);
                        }}
                      >
                        <ShieldCheck size={14} />
                        <span>Users & Roles</span>
                      </button>
                    </div>
                  )}

                  <div className="user-popover-divider" />

                  <button
                    type="button"
                    className="user-popover-signout-btn"
                    onClick={() => {
                      setUserMenuOpen(false);
                      void logout();
                    }}
                  >
                    <LogOut size={15} />
                    <span>Sign Out</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </header>

        <nav className="secondary-nav" aria-label="Feature navigation">
          <button
            className={`secondary-nav-item ${showProjectOverview ? "active" : ""}`}
            onClick={() => setActiveWorkspace(PROJECT_OVERVIEW_VALUE)}
          >
            Project Overview
          </button>
          <button
            className={`secondary-nav-item ${activeWorkspace === VALIDATION_DASHBOARD_VALUE ? "active" : ""}`}
            onClick={() => setActiveWorkspace(VALIDATION_DASHBOARD_VALUE)}
          >
            Validation
          </button>
          <button
            className={`secondary-nav-item ${activeWorkspace === REPORTING_VALUE ? "active" : ""}`}
            onClick={() => setActiveWorkspace(REPORTING_VALUE)}
          >
            Reports
          </button>
          <button
            className={`secondary-nav-item ${activeWorkspace === AI_INSIGHTS_VALUE ? "active" : ""}`}
            onClick={() => setActiveWorkspace(AI_INSIGHTS_VALUE)}
          >
            Insights
          </button>

          <button
            className={`secondary-nav-item ${activeWorkspace === AUDIT_LOG_VALUE ? "active" : ""}`}
            onClick={() => setActiveWorkspace(AUDIT_LOG_VALUE)}
          >
            Audit Log
          </button>
          <button
            className={`secondary-nav-item ${activeWorkspace === CHAT_VALUE ? "active" : ""}`}
            onClick={() => setActiveWorkspace(CHAT_VALUE)}
          >
            Project Query
          </button>
          {user && store.selectedProjectId && (
            <button
              className={`secondary-nav-item ${activeWorkspace === CHANGE_REQUESTS_VALUE ? "active" : ""}`}
              onClick={() => setActiveWorkspace(CHANGE_REQUESTS_VALUE)}
              title={user.role === "admin" ? "Developer changes awaiting your approval" : "Your change request"}
            >
              Change Requests
              {changeRequestBadge > 0 && <span className="nav-pending-badge" style={{ marginLeft: 6 }}>{changeRequestBadge}</span>}
            </button>
          )}
          {(!user || user.role === "admin") && (
            <button
              className={`secondary-nav-item ${activeWorkspace === ENVIRONMENTS_VALUE ? "active" : ""}`}
              onClick={() => setActiveWorkspace(ENVIRONMENTS_VALUE)}
            >
              Environments
            </button>
          )}
          {user?.role === "admin" && (
            <button
              className={`secondary-nav-item ${activeWorkspace === ADMIN_VALUE ? "active" : ""}`}
              onClick={() => setActiveWorkspace(ADMIN_VALUE)}
            >
              Admin
            </button>
          )}
          {user?.role === "admin" && (
            <button
              className={`secondary-nav-item ${activeWorkspace === USERS_VALUE ? "active" : ""}`}
              onClick={() => setActiveWorkspace(USERS_VALUE)}
            >
              Users & Roles
            </button>
          )}
          {user?.role === "admin" && (
            <button
              className={`secondary-nav-item ${activeWorkspace === CONFIG_EDITOR_VALUE ? "active" : ""}`}
              onClick={() => setActiveWorkspace(CONFIG_EDITOR_VALUE)}
            >
              Config
            </button>
          )}
        </nav>

        <aside className="sidebar workbench-nav">
          <div className="sidebar-fixed-header">
            <div className="nav-search search-box">
              <Search size={14} />
              <input
                value={navSearch}
                onChange={(event) => setNavSearch(event.target.value)}
                placeholder="Search dimensions"
                aria-label="Search dimensions"
              />
            </div>

            <div className="sidebar-section-header">
              <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                <span className="sidebar-label">DIMENSIONS</span>
                <span style={{ fontSize: "0.8rem", color: "var(--muted)", fontWeight: 600 }}>
                  {dimensionNavItems.length} total
                </span>
              </div>
              <StatusBadge
                tone={
                  issueSummary.blocksExport
                    ? "danger"
                    : "success"
                }
              >
                {issueSummary.total
                  ? `${issueSummary.total} errors`
                  : "No errors"}
              </StatusBadge>
            </div>
          </div>

          <div className="sidebar-tree-scroll-container">
            {store.dimensions.length === 0 ? (
              <div className="empty-sidebar">
                Create or seed a project to begin.
              </div>
            ) : (
              <DimensionTreeNav
                dimensions={store.dimensions}
                issues={store.issues}
                activeDimensionId={activeDimension?.id ?? null}
                searchQuery={navSearch}
                blockedSeverities={appConfig.validation.exportBlockedBySeverities}
                pendingCounts={pendingCounts}
                onSelectDimension={(id) => {
                  setActiveWorkspace(id);
                }}
              />
            )}
          </div>
        </aside>

        <main className="main" id="main-content">
          {configError && (
            <div className="banner error">
              Configuration failed to load. Using defaults: {configError}
            </div>
          )}
          {store.error && <div className="banner error">{store.error}</div>}
          {status && <div className="banner">{status}</div>}

          {activeWorkspace === CONFIG_EDITOR_VALUE && user?.role === "admin" ? (
            <ConfigEditor
              appConfig={appConfig}
              onConfigSaved={() => window.location.reload()}
            />
          ) : activeWorkspace === VALIDATION_DASHBOARD_VALUE ? (
            <ValidationDashboard
              issues={store.issues}
              dimensions={store.dimensions}
              appConfig={appConfig}
              onNavigateDimension={setActiveWorkspace}
            />
          ) : activeWorkspace === REPORTING_VALUE && store.selectedProjectId ? (
            <ReportingDashboard projectId={store.selectedProjectId} />
          ) : activeWorkspace === AI_INSIGHTS_VALUE &&
            store.selectedProjectId ? (
            <AIInsightsPanel
              projectId={store.selectedProjectId}
              onNavigateDimension={navigateToDimension}
            />
          ) : activeWorkspace === AUDIT_LOG_VALUE && store.selectedProjectId ? (
            <AuditLogViewer
              projectId={store.selectedProjectId}
              dimensions={store.dimensions}
              appConfig={appConfig}
            />
          ) : activeWorkspace === CHAT_VALUE && store.selectedProjectId ? (
            <ProjectQueryPanel
              projectId={store.selectedProjectId}
              dimensions={store.dimensions}
              onNavigateTarget={(target) => {
                setQueryTarget(target);
                if (target.kind === "member" && target.dimensionId) setActiveWorkspace(target.dimensionId);
                else if (target.kind === "dimension") setActiveWorkspace(target.dimensionId);
                else if (target.kind === "surface") {
                  const targetWorkspace = target.surface === "validation"
                    ? VALIDATION_DASHBOARD_VALUE
                    : target.surface === "compare"
                      ? REPORTING_VALUE
                      : target.surface === "change-sets"
                        ? PROJECT_OVERVIEW_VALUE
                        : AI_INSIGHTS_VALUE;
                  setActiveWorkspace(targetWorkspace);
                }
              }}
            />
          ) : activeWorkspace === ADMIN_VALUE && user?.role === "admin" ? (
            <AdminPanel
              appConfig={appConfig}
              projectId={store.selectedProjectId}
            />
          ) : activeWorkspace === ENVIRONMENTS_VALUE ? (
            <EnvironmentPanel projectId={store.selectedProjectId ?? undefined} />
          ) : activeWorkspace === USERS_VALUE && user?.role === "admin" ? (
            <UserManagementPanel />
          ) : activeWorkspace === CHANGE_REQUESTS_VALUE && store.selectedProjectId ? (
            <ChangeRequestsPanel
              projectId={store.selectedProjectId}
              onChanged={() => {
                void refreshPendingCounts();
                void store.refresh(store.selectedProjectId ?? undefined);
              }}
            />
          ) : !showProjectOverview &&
            activeDimension &&
            store.selectedProjectId ? (
            <DimensionWorkspace
              projectId={store.selectedProjectId}
              dimension={activeDimension}
              issues={store.issues}
              initialEntityFocus={
                pendingEntityFocus &&
                pendingEntityFocus.dimensionId === activeDimension.id
                  ? { id: pendingEntityFocus.entityId, kind: pendingEntityFocus.kind }
                  : null
              }
              onEntityFocusConsumed={() => setPendingEntityFocus(null)}
              focusMemberKey={
                focusMember && focusMember.dimensionId === activeDimension.id
                  ? focusMember.memberKey
                  : null
              }
              onFocusMemberConsumed={() => setFocusMember(null)}
              onRefresh={() => {
                store.refresh(store.selectedProjectId ?? undefined);
                void refreshPendingCounts();
              }}
              onWorkflowChanged={refreshPendingCounts}
              onDimensionDeleted={() => {
                setStatus("Dimension deleted");
                setActiveWorkspace(PROJECT_OVERVIEW_VALUE);
                void store.refresh(store.selectedProjectId ?? undefined);
              }}
              onDimensionRecreated={(created) => {
                setStatus(`Created ${created.dimensionName}`);
                setActiveWorkspace(created.id);
                void store.refresh(store.selectedProjectId ?? undefined);
              }}
              appConfig={appConfig}
              exportAvailability={exportAvailability}
              queryTarget={queryTarget}
            />
          ) : (
            <Dashboard
              dimensions={store.dimensions}
              summary={store.summary}
              project={selectedProject}
              issues={store.issues}
              onOpenDimension={setActiveWorkspace}
              onOpenEntity={(dimId, entityId, kind) => {
                setPendingEntityFocus({ dimensionId: dimId, entityId, kind });
                setActiveWorkspace(dimId);
              }}
              onProjectChanged={(projectId) => {
                setStatus("Project snapshot action completed");
                void store.refresh(projectId);
              }}
              appConfig={appConfig}
            />
          )}
        </main>

        <CreateProjectModal
          open={createProjectOpen}
          onClose={() => setCreateProjectOpen(false)}
          onCreated={(projectId) => {
            setStatus("Project created");
            void store.refresh(projectId);
          }}
        />
        <ImportModal
          open={importOpen}
          onClose={() => setImportOpen(false)}
          onImported={(projectId) => {
            setStatus("Import complete");
            void store.refresh(projectId);
          }}
          projects={store.projects}
          selectedProjectId={store.selectedProjectId}
          enabledDimensionTypes={appConfig.dimensions.enabledTypes}
        />
        <ExportModal
          open={exportOpen}
          onClose={() => setExportOpen(false)}
          projectId={store.selectedProjectId}
          appConfig={appConfig}
          exportAvailability={exportAvailability}
        />
        <OpenProjectModal
          open={openProjectOpen}
          onClose={() => setOpenProjectOpen(false)}
          projects={store.projects}
          selectedProjectId={store.selectedProjectId}
          onOpenProject={(projectId) => {
            setStatus("Project loaded");
            void store.refresh(projectId);
          }}
          onDeleteProject={() => {
            void store.refresh();
          }}
        />
        <SaveAsModal
          open={saveAsOpen}
          onClose={() => setSaveAsOpen(false)}
          projectId={store.selectedProjectId}
          activeVersionLabel={selectedProject?.versionLabel ?? null}
          onSaved={(message) => {
            setStatus(message);
            void store.refresh();
          }}
        />
      </div>
    </ToastProvider>
  );
}
