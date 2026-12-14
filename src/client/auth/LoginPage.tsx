import { useState, type FormEvent } from "react";
import { ArrowRight, CheckCircle2, Code, Eye, EyeOff, Layers, Lock, Mail, Shield, User } from "lucide-react";
import { useAuth } from "./useAuth";

interface QuickAccount {
  name: string;
  role: "Admin" | "Developer";
  email: string;
  badge: string;
  color: string;
  desc: string;
}

const QUICK_ACCOUNTS: QuickAccount[] = [
  {
    name: "Naga",
    role: "Admin",
    email: "naga@dimbuilder.local",
    badge: "Admin",
    color: "#3b82f6",
    desc: "Full Admin, Users & Roles, Workflow Approvals",
  },
  {
    name: "Karthikeya",
    role: "Developer",
    email: "karthikeya@dimbuilder.local",
    badge: "Developer",
    color: "#10b981",
    desc: "Dimension Builder, Hierarchy Staging & Edits",
  },
  {
    name: "Anirudh",
    role: "Developer",
    email: "anirudh@dimbuilder.local",
    badge: "Developer",
    color: "#8b5cf6",
    desc: "Dimension Builder, Hierarchy Staging & Edits",
  },
];

export function LoginPage() {
  const { login, authStatus } = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [activeAccount, setActiveAccount] = useState<string | null>(null);

  // Snowflake ingress sign-in: identity comes from the Snowflake session, there is no app password.
  if (authStatus?.strategy === "snowflake") {
    return (
      <div className="login-page-container">
        <div className="login-glow-bg" />
        <div className="login-wrapper">
          <div className="login-card-modern">
            <div className="login-brand-header">
              <div className="login-logo-pill">
                <Layers size={22} className="login-logo-icon" />
                <span>OneStream XF</span>
              </div>
              <h1 className="login-title">Dimension Builder</h1>
              <p className="login-desc">
                You are not signed in through Snowflake, or your Snowflake user does not have access to this app.
                Open the app from its Snowflake endpoint URL and sign in with your Snowflake account.
              </p>
            </div>
            <button type="button" className="login-submit-btn" onClick={() => window.location.reload()}>
              <span>Try again</span>
              <ArrowRight size={16} />
            </button>
          </div>
        </div>
      </div>
    );
  }

  async function handleLoginWith(loginEmail: string, loginPass: string) {
    setError("");
    setSubmitting(true);
    try {
      await login(loginEmail, loginPass);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Login failed";
      try {
        const parsed = JSON.parse(message) as { error?: string };
        setError(parsed.error ?? message);
      } catch {
        setError(message);
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    await handleLoginWith(email, password);
  }

  function selectQuickAccount(acc: QuickAccount) {
    setEmail(acc.email);
    setPassword("1234567890");
    setActiveAccount(acc.name);
    setError("");
  }

  return (
    <div className="login-page-container">
      <div className="login-glow-bg" />
      <div className="login-wrapper">
        <div className="login-card-modern">
          <div className="login-brand-header">
            <div className="login-logo-pill">
              <Layers size={22} className="login-logo-icon" />
              <span>OneStream XF</span>
            </div>
            <h1 className="login-title">Dimension Builder</h1>
            <p className="login-desc">Enterprise Metadata Management & RBAC Workflow Platform</p>
          </div>

          <div className="login-quick-section">
            <div className="login-section-label">
              <span>Select Profile for 1-Click Access</span>
            </div>
            <div className="login-quick-grid">
              {QUICK_ACCOUNTS.map((acc) => {
                const isSelected = activeAccount === acc.name || email === acc.email;
                return (
                  <button
                    key={acc.name}
                    type="button"
                    className={`login-quick-chip ${isSelected ? "selected" : ""}`}
                    onClick={() => selectQuickAccount(acc)}
                    title={`Click to fill credentials for ${acc.name} (${acc.role})`}
                  >
                    <div className="quick-chip-avatar" style={{ backgroundColor: `${acc.color}20`, color: acc.color }}>
                      {acc.role === "Admin" ? <Shield size={16} /> : <Code size={16} />}
                    </div>
                    <div className="quick-chip-info">
                      <div className="quick-chip-header">
                        <strong>{acc.name}</strong>
                        <span className={`quick-chip-badge ${acc.role.toLowerCase()}`}>{acc.badge}</span>
                      </div>
                      <span className="quick-chip-desc">{acc.desc}</span>
                    </div>
                    {isSelected && <CheckCircle2 size={16} className="quick-chip-check" />}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="login-divider-row">
            <span className="login-divider-line" />
            <span className="login-divider-text">or enter credentials</span>
            <span className="login-divider-line" />
          </div>

          <form className="login-form-modern" onSubmit={(e) => void handleSubmit(e)}>
            <div className="login-field-modern">
              <label htmlFor="login-email">Email Address</label>
              <div className="login-input-wrapper">
                <Mail size={16} className="input-icon" />
                <input
                  id="login-email"
                  type="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    setActiveAccount(null);
                  }}
                  placeholder="name@dimbuilder.local"
                  required
                  autoComplete="email"
                />
              </div>
            </div>

            <div className="login-field-modern">
              <label htmlFor="login-password">Password</label>
              <div className="login-input-wrapper">
                <Lock size={16} className="input-icon" />
                <input
                  id="login-password"
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••••"
                  required
                  autoComplete="current-password"
                />
                <button
                  type="button"
                  className="password-toggle-btn"
                  onClick={() => setShowPassword(!showPassword)}
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  tabIndex={-1}
                >
                  {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </div>

            {error && <div className="login-error-banner">{error}</div>}

            <button type="submit" className="login-submit-btn" disabled={submitting || !email || !password}>
              <span>{submitting ? "Signing in..." : "Sign In to Workspace"}</span>
              <ArrowRight size={16} />
            </button>
          </form>

          {authStatus?.strategy === "oidc" && authStatus.oidcAuthorizeUrl && (
            <div className="login-sso-section">
              <a href={authStatus.oidcAuthorizeUrl} className="login-sso-link">
                Sign in with OneStream SSO (Azure AD)
              </a>
            </div>
          )}

          <div className="login-footer-hint">
            <span>Default seeded password for all profiles is <code>1234567890</code></span>
          </div>
        </div>
      </div>
    </div>
  );
}
