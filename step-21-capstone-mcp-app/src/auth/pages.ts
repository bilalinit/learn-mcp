import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import {
  AUTH_BASE_PATH,
  type AuthEnv,
  type AuthInstance,
  listUserOrganizationsFromDb,
  lookupCompanyMemberContext,
  recoverIncompleteInitialOwnerOrgsForUser,
  resolveAuthSecret,
} from "./auth";
import {
  acceptInvitationForSignedInUser,
  inspectInvitationForSignedInUser,
} from "./members";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function serializeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function htmlResponse(html: string, nonce: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      Pragma: "no-cache",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": [
        "default-src 'none'",
        `style-src 'nonce-${nonce}'`,
        `script-src 'nonce-${nonce}'`,
        "connect-src 'self'",
        "form-action 'self'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
    },
  });
}

function renderLayout(params: {
  title: string;
  subtitle: string;
  body: string;
  script: string;
  nonce: string;
}): string {
  const { title, subtitle, body, script, nonce } = params;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — Stockroom Inventory</title>
  <style nonce="${nonce}">
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
    body { margin: 0; padding: 24px; min-height: 100vh; display: grid; place-items: center; background: #0f172a; color: #e2e8f0; }
    .card { width: 100%; max-width: 440px; background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 24px; box-shadow: 0 20px 50px rgba(0,0,0,.35); }
    .brand { font-size: 12px; text-transform: uppercase; letter-spacing: .08em; color: #38bdf8; font-weight: 700; margin-bottom: 6px; }
    h1 { margin: 0 0 6px; font-size: 22px; line-height: 1.25; }
    p.sub { margin: 0 0 18px; color: #94a3b8; font-size: 14px; line-height: 1.45; }
    .tabs { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 16px; }
    .tab { padding: 9px 12px; border-radius: 8px; border: 1px solid #334155; background: #0f172a; color: #94a3b8; font-weight: 600; cursor: pointer; }
    .tab.active { background: #0284c7; border-color: #0284c7; color: #fff; }
    label { display: block; font-size: 13px; font-weight: 600; margin: 12px 0 6px; color: #cbd5e1; }
    input[type="text"], input[type="email"], input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 14px; }
    .btn { width: 100%; margin-top: 16px; padding: 11px 14px; border-radius: 8px; border: 0; background: #0284c7; color: #fff; font-weight: 600; font-size: 14px; cursor: pointer; }
    .btn.secondary { background: #334155; color: #e2e8f0; margin-top: 10px; }
    .btn-link { display: block; text-align: center; text-decoration: none; box-sizing: border-box; }
    .btn:disabled { opacity: 0.6; cursor: wait; }
    .hidden { display: none; }
    .error { margin-top: 12px; padding: 10px 12px; border-radius: 8px; background: rgba(239, 68, 68, .15); border: 1px solid #ef4444; color: #fecaca; font-size: 13px; }
    .info { margin-top: 12px; padding: 12px; border-radius: 8px; background: rgba(56, 189, 248, .12); border: 1px solid #0284c7; color: #bae6fd; font-size: 13px; }
    .meta { background: #0f172a; border: 1px solid #334155; border-radius: 10px; padding: 12px 14px; font-size: 13px; line-height: 1.5; margin-bottom: 14px; }
    .meta dt { color: #94a3b8; font-size: 12px; margin-top: 8px; }
    .meta dt:first-child { margin-top: 0; }
    .meta dd { margin: 2px 0 0; word-break: break-word; font-weight: 600; }
    .org-option { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 12px; border: 1px solid #334155; border-radius: 8px; background: #0f172a; margin-top: 8px; cursor: pointer; font-weight: 500; }
    .badge { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; padding: 2px 8px; border-radius: 999px; background: #1e293b; border: 1px solid #475569; color: #38bdf8; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  </style>
</head>
<body>
  <main class="card">
    <div class="brand">Stockroom Inventory MCP</div>
    <h1>${escapeHtml(title)}</h1>
    <p class="sub">${escapeHtml(subtitle)}</p>
    ${body}
    <div id="status-msg" class="error hidden" role="alert"></div>
  </main>
  <script nonce="${nonce}">${script}</script>
</body>
</html>`;
}

/**
 * Extract Better Auth's signed OAuth query string and verify its HMAC signature
 * before trusting any query parameters on `/sign-in`, `/select-organization`, or `/consent`.
 */
async function extractVerifiedOAuthQuery(
  requestUrl: URL,
  secret: string
): Promise<{ present: boolean; rawQuery: string; params: URLSearchParams | null }> {
  const params = requestUrl.searchParams;
  if (!params.has("sig")) {
    return { present: false, rawQuery: "", params: null };
  }

  const signedKeys = new Set(["sig", "ba_param", ...params.getAll("ba_param")]);
  const signedParams = new URLSearchParams(
    [...params].filter(([key]) => signedKeys.has(key))
  );
  const rawQuery = signedParams.toString();
  const valid = await verifyOAuthQueryParams(rawQuery, secret);
  return {
    present: true,
    rawQuery,
    params: valid ? signedParams : null,
  };
}

function formatRedirectTargetSummary(rawRedirectUri: string | null): string {
  if (!rawRedirectUri) {
    return "(not specified)";
  }
  try {
    const parsed = new URL(rawRedirectUri);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.host;
    }
    return rawRedirectUri;
  } catch {
    return rawRedirectUri;
  }
}

function formatClientOriginSummary(clientId: string): string | null {
  try {
    const parsed = new URL(clientId);
    if (parsed.protocol === "https:") {
      return parsed.host;
    }
    return null;
  } catch {
    return null;
  }
}

async function renderSignInPage(
  request: Request,
  secret: string
): Promise<Response> {
  const nonce = generateNonce();
  const requestUrl = new URL(request.url);
  const verified = await extractVerifiedOAuthQuery(requestUrl, secret);

  if (verified.present && !verified.params) {
    return htmlResponse(
      renderLayout({
        title: "Invalid or expired sign-in request",
        subtitle: "The OAuth authorization request signature is invalid or has expired. Return to your AI client and start connecting again.",
        body: "",
        script: "",
        nonce,
      }),
      nonce,
      400
    );
  }

  const safeRedirect = (() => {
    const raw = requestUrl.searchParams.get("redirect")?.trim() ?? "";
    if (
      raw.startsWith("/") &&
      !raw.startsWith("//") &&
      !/[\u0000-\u001f\u007f]/.test(raw)
    ) {
      return raw;
    }
    return "";
  })();

  const oauthQueryJson = serializeInlineJson(verified.rawQuery);
  const authBaseJson = serializeInlineJson(AUTH_BASE_PATH);
  const safeRedirectJson = serializeInlineJson(safeRedirect);

  const body = `
    <div class="tabs">
      <button type="button" id="tab-signin" class="tab active">Sign In</button>
      <button type="button" id="tab-signup" class="tab">Sign Up</button>
    </div>

    <form id="signin-form">
      <label for="signin-email">Email</label>
      <input id="signin-email" name="email" type="email" autocomplete="email" required />
      <label for="signin-password">Password</label>
      <input id="signin-password" name="password" type="password" autocomplete="current-password" required />
      <button type="submit" class="btn" id="signin-submit">Sign In</button>
    </form>

    <form id="signup-form" class="hidden">
      <label for="signup-name">Your Name</label>
      <input id="signup-name" name="name" type="text" autocomplete="name" maxlength="80" required />
      <label for="signup-company">Company Name (optional)</label>
      <input id="signup-company" name="companyName" type="text" maxlength="80" placeholder="Defaults to Your Name's Workspace" />
      <label for="signup-email">Work Email</label>
      <input id="signup-email" name="email" type="email" autocomplete="email" required />
      <label for="signup-password">Password (8+ characters)</label>
      <input id="signup-password" name="password" type="password" autocomplete="new-password" minlength="8" required />
      <button type="submit" class="btn" id="signup-submit">Create Account &amp; Workspace</button>
    </form>
  `;

  const script = `
    const oauthQuery = ${oauthQueryJson};
    const authBase = ${authBaseJson};
    const safeRedirect = ${safeRedirectJson};
    const tabIn = document.getElementById("tab-signin");
    const tabUp = document.getElementById("tab-signup");
    const formIn = document.getElementById("signin-form");
    const formUp = document.getElementById("signup-form");
    const statusMsg = document.getElementById("status-msg");

    function setError(msg) {
      statusMsg.className = "error";
      statusMsg.textContent = msg;
      statusMsg.classList.remove("hidden");
    }
    function setInfo(msg) {
      statusMsg.className = "info";
      statusMsg.textContent = msg;
      statusMsg.classList.remove("hidden");
    }
    function clearMsg() {
      statusMsg.classList.add("hidden");
      statusMsg.textContent = "";
    }

    tabIn.addEventListener("click", () => {
      tabIn.classList.add("active");
      tabUp.classList.remove("active");
      formIn.classList.remove("hidden");
      formUp.classList.add("hidden");
      clearMsg();
    });
    tabUp.addEventListener("click", () => {
      tabUp.classList.add("active");
      tabIn.classList.remove("active");
      formUp.classList.remove("hidden");
      formIn.classList.add("hidden");
      clearMsg();
    });

    async function submitAuth(endpoint, payload, button) {
      clearMsg();
      button.disabled = true;
      try {
        if (oauthQuery) {
          payload.oauth_query = oauthQuery;
        }
        const res = await fetch(authBase + endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify(payload),
          credentials: "same-origin",
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setError(data.message || data.error_description || data.error || "Authentication failed (" + res.status + ").");
          return;
        }
        if (data && data.redirect && data.url) {
          window.location.assign(data.url);
          return;
        }
        if (!oauthQuery && safeRedirect) {
          window.location.assign(safeRedirect);
          return;
        }
        setInfo("Signed in as " + ((data.user && data.user.email) || "user") + ". You can now return to your MCP client.");
      } catch (err) {
        setError("Network error while contacting auth server.");
      } finally {
        button.disabled = false;
      }
    }

    formIn.addEventListener("submit", (e) => {
      e.preventDefault();
      submitAuth("/sign-in/email", {
        email: document.getElementById("signin-email").value.trim(),
        password: document.getElementById("signin-password").value,
      }, document.getElementById("signin-submit"));
    });

    formUp.addEventListener("submit", (e) => {
      e.preventDefault();
      const companyName = document.getElementById("signup-company").value.trim();
      submitAuth("/sign-up/email", {
        name: document.getElementById("signup-name").value.trim(),
        email: document.getElementById("signup-email").value.trim(),
        password: document.getElementById("signup-password").value,
        ...(companyName ? { companyName } : {}),
      }, document.getElementById("signup-submit"));
    });
  `;

  return htmlResponse(
    renderLayout({
      title: "Sign in to Stockroom Inventory",
      subtitle:
        "Sign in with an existing account or create a new account and personal company workspace to connect your AI assistant.",
      body,
      script,
      nonce,
    }),
    nonce
  );
}

async function renderSelectOrganizationPage(
  request: Request,
  env: AuthEnv,
  secret: string,
  getAuth: () => AuthInstance
): Promise<Response> {
  const nonce = generateNonce();
  const requestUrl = new URL(request.url);
  const verified = await extractVerifiedOAuthQuery(requestUrl, secret);

  if (!verified.present || !verified.params) {
    return htmlResponse(
      renderLayout({
        title: "Invalid or expired request",
        subtitle: "The OAuth authorization request signature is missing, invalid, or expired.",
        body: "",
        script: "",
        nonce,
      }),
      nonce,
      400
    );
  }

  const sessionData = await getAuth().api.getSession({ headers: request.headers });
  if (!sessionData) {
    return new Response(null, {
      status: 302,
      headers: {
        Location: `/sign-in?${verified.rawQuery}`,
        "Cache-Control": "no-store",
      },
    });
  }

  await recoverIncompleteInitialOwnerOrgsForUser(env.DB, sessionData.user.id);
  const orgs = await listUserOrganizationsFromDb(env.DB, sessionData.user.id);
  const activeOrgId = sessionData.session.activeOrganizationId;

  const orgRadios = orgs
    .map((org, idx) => {
      const checked = org.id === activeOrgId || (!activeOrgId && idx === 0) ? "checked" : "";
      return `<label class="org-option">
        <span>
          <input type="radio" name="organizationId" value="${escapeHtml(org.id)}" ${checked} />
          ${escapeHtml(org.name)}
        </span>
        <span class="badge">${escapeHtml(org.businessRole)}</span>
      </label>`;
    })
    .join("\n");

  const body = `
    <form id="org-form">
      ${orgRadios || '<p class="error">No company memberships found for this account.</p>'}
      <button type="submit" class="btn" id="org-submit" ${orgs.length === 0 ? "disabled" : ""}>Continue with Selected Company</button>
    </form>
  `;

  const script = `
    const oauthQuery = ${serializeInlineJson(verified.rawQuery)};
    const authBase = ${serializeInlineJson(AUTH_BASE_PATH)};
    const form = document.getElementById("org-form");
    const submitBtn = document.getElementById("org-submit");
    const statusMsg = document.getElementById("status-msg");

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      statusMsg.classList.add("hidden");
      const selected = form.querySelector('input[name="organizationId"]:checked');
      if (!selected) {
        statusMsg.className = "error";
        statusMsg.textContent = "Please choose a company.";
        statusMsg.classList.remove("hidden");
        return;
      }
      submitBtn.disabled = true;
      try {
        const setRes = await fetch(authBase + "/organization/set-active", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ organizationId: selected.value }),
          credentials: "same-origin",
        });
        if (!setRes.ok) {
          const err = await setRes.json().catch(() => ({}));
          throw new Error(err.message || "Failed to select company.");
        }
        const contRes = await fetch(authBase + "/oauth2/continue", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ postLogin: true, oauth_query: oauthQuery }),
          credentials: "same-origin",
        });
        const data = await contRes.json().catch(() => ({}));
        if (!contRes.ok) {
          throw new Error(data.error_description || data.message || "Failed to continue authorization.");
        }
        if (data && data.redirect && data.url) {
          window.location.assign(data.url);
        }
      } catch (err) {
        statusMsg.className = "error";
        statusMsg.textContent = err instanceof Error ? err.message : "Failed to continue.";
        statusMsg.classList.remove("hidden");
      } finally {
        submitBtn.disabled = false;
      }
    });
  `;

  return htmlResponse(
    renderLayout({
      title: "Choose your company",
      subtitle: `Signed in as ${sessionData.user.email}. Choose which company workspace this connection may access.`,
      body,
      script,
      nonce,
    }),
    nonce
  );
}

async function renderConsentPage(
  request: Request,
  env: AuthEnv,
  secret: string,
  getAuth: () => AuthInstance
): Promise<Response> {
  const nonce = generateNonce();
  const requestUrl = new URL(request.url);
  const verified = await extractVerifiedOAuthQuery(requestUrl, secret);

  if (!verified.present || !verified.params) {
    return htmlResponse(
      renderLayout({
        title: "Invalid or expired consent request",
        subtitle: "The OAuth authorization request signature is invalid or has expired.",
        body: "",
        script: "",
        nonce,
      }),
      nonce,
      400
    );
  }

  const auth = getAuth();
  const sessionData = await auth.api.getSession({ headers: request.headers });
  if (!sessionData) {
    return new Response(null, {
      status: 302,
      headers: {
        Location: `/sign-in?${verified.rawQuery}`,
        "Cache-Control": "no-store",
      },
    });
  }

  const clientId = verified.params.get("client_id") ?? "";
  let clientName = clientId;
  try {
    const publicClient = await auth.api.getOAuthClientPublic({
      query: { client_id: clientId },
      headers: request.headers,
    });
    if (publicClient?.client_name) {
      clientName = publicClient.client_name;
    }
  } catch {
    return htmlResponse(
      renderLayout({
        title: "Unknown client application",
        subtitle: "The requesting OAuth client could not be verified or is disabled.",
        body: "",
        script: "",
        nonce,
      }),
      nonce,
      404
    );
  }

  const activeOrgId = sessionData.session.activeOrganizationId;
  const membership = activeOrgId
    ? await lookupCompanyMemberContext(env.DB, sessionData.user.id, activeOrgId)
    : null;

  if (!membership) {
    return new Response(null, {
      status: 302,
      headers: {
        Location: `/select-organization?${verified.rawQuery}`,
        "Cache-Control": "no-store",
      },
    });
  }

  const cimdHost = formatClientOriginSummary(clientId);
  const redirectSummary = formatRedirectTargetSummary(verified.params.get("redirect_uri"));
  const requestedScope = verified.params.get("scope") ?? "openid profile";

  const body = `
    <dl class="meta">
      <dt>Application (self-reported name)</dt>
      <dd>${escapeHtml(clientName)}</dd>
      ${
        cimdHost
          ? `<dt>Client Metadata Host</dt><dd><code>${escapeHtml(cimdHost)}</code></dd>`
          : `<dt>Client ID</dt><dd><code>${escapeHtml(clientId)}</code></dd>`
      }
      <dt>Redirects back to</dt>
      <dd><code>${escapeHtml(redirectSummary)}</code></dd>
      <dt>Signed in as</dt>
      <dd>${escapeHtml(sessionData.user.name)} (${escapeHtml(sessionData.user.email)})</dd>
      <dt>Authorized Company &amp; Role</dt>
      <dd>${escapeHtml(membership.companyName)} <span class="badge">${escapeHtml(membership.businessRole)}</span></dd>
      <dt>Requested Scopes</dt>
      <dd><code>${escapeHtml(requestedScope)}</code></dd>
    </dl>
    <button type="button" class="btn" id="approve-btn">Approve Access</button>
    <button type="button" class="btn secondary" id="deny-btn">Deny</button>
  `;

  const script = `
    const oauthQuery = ${serializeInlineJson(verified.rawQuery)};
    const authBase = ${serializeInlineJson(AUTH_BASE_PATH)};
    const approveBtn = document.getElementById("approve-btn");
    const denyBtn = document.getElementById("deny-btn");
    const statusMsg = document.getElementById("status-msg");

    async function sendConsent(accept) {
      statusMsg.classList.add("hidden");
      approveBtn.disabled = true;
      denyBtn.disabled = true;
      try {
        const res = await fetch(authBase + "/oauth2/consent", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ accept, oauth_query: oauthQuery }),
          credentials: "same-origin",
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error_description || data.message || "Consent submission failed.");
        }
        if (data && data.redirect && data.url) {
          window.location.assign(data.url);
        }
      } catch (err) {
        statusMsg.className = "error";
        statusMsg.textContent = err instanceof Error ? err.message : "Failed to submit consent.";
        statusMsg.classList.remove("hidden");
        approveBtn.disabled = false;
        denyBtn.disabled = false;
      }
    }

    approveBtn.addEventListener("click", () => sendConsent(true));
    denyBtn.addEventListener("click", () => sendConsent(false));
  `;

  return htmlResponse(
    renderLayout({
      title: "Authorize access",
      subtitle: "Review the application details and company scope before granting access to your Stockroom Inventory workspace.",
      body,
      script,
      nonce,
    }),
    nonce
  );
}

function cleanErrorText(value: string | null, maxLength: number): string {
  if (!value) {
    return "";
  }
  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function renderAuthErrorPage(request: Request): Response {
  const nonce = generateNonce();
  const { searchParams } = new URL(request.url);
  const errorCode =
    cleanErrorText(searchParams.get("error"), 120) || "unknown_error";
  const errorDescription =
    cleanErrorText(searchParams.get("error_description"), 500) ||
    "The authorization request could not be completed. Return to sign-in to start again.";

  const body = `
    <dl class="meta">
      <dt>Error Code</dt>
      <dd><code>${escapeHtml(errorCode)}</code></dd>
      <dt>Details</dt>
      <dd>${escapeHtml(errorDescription)}</dd>
    </dl>
    <a class="btn btn-link" href="/sign-in">Return to Sign In</a>
  `;

  return htmlResponse(
    renderLayout({
      title: "Authorization Error",
      subtitle:
        "Your sign-in or OAuth authorization request could not be completed.",
      body,
      script: "",
      nonce,
    }),
    nonce
  );
}

export function configurationErrorHtmlResponse(): Response {
  const nonce = generateNonce();
  return htmlResponse(
    renderLayout({
      title: "Authentication unavailable",
      subtitle:
        "This server is temporarily unavailable due to a configuration issue. Please contact the workspace administrator.",
      body: "",
      script: "",
      nonce,
    }),
    nonce,
    500
  );
}

function jsonNoStore(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      Pragma: "no-cache",
    },
  });
}

async function handleAcceptInvitationPage(
  request: Request,
  env: AuthEnv,
  getAuth: () => AuthInstance
): Promise<Response> {
  const requestUrl = new URL(request.url);
  const auth = getAuth();

  if (request.method === "POST") {
    const sessionData = await auth.api.getSession({ headers: request.headers });
    if (!sessionData) {
      return jsonNoStore(
        { error: "unauthorized", message: "Sign in before accepting an invitation." },
        401
      );
    }

    let invitationId = requestUrl.searchParams.get("id")?.trim() ?? "";
    const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
    if (!invitationId && contentType.includes("application/json")) {
      const payload = (await request.json().catch(() => ({}))) as { id?: unknown };
      if (typeof payload.id === "string") {
        invitationId = payload.id.trim();
      }
    } else if (!invitationId && contentType.includes("application/x-www-form-urlencoded")) {
      const form = await request.formData().catch(() => null);
      const rawId = form?.get("id");
      if (typeof rawId === "string") {
        invitationId = rawId.trim();
      }
    }

    const result = await acceptInvitationForSignedInUser(
      auth,
      env.DB,
      {
        sessionId: sessionData.session.id,
        user: {
          id: sessionData.user.id,
          email: sessionData.user.email,
          emailVerified: Boolean(sessionData.user.emailVerified),
        },
      },
      invitationId
    );

    if (!result.ok) {
      return jsonNoStore(
        { error: "invitation_rejected", message: result.message },
        result.status
      );
    }

    return jsonNoStore({
      ok: true,
      organizationId: result.organizationId,
      companyName: result.companyName,
      authRole: result.authRole,
      businessRole: result.businessRole,
      role: result.businessRole,
      alreadyMember: result.alreadyMember,
    });
  }

  const nonce = generateNonce();
  const invitationId = requestUrl.searchParams.get("id")?.trim() ?? "";
  const sessionData = await auth.api.getSession({ headers: request.headers });
  if (!sessionData) {
    const nextPath = `/accept-invitation${requestUrl.search}`;
    return new Response(null, {
      status: 302,
      headers: {
        Location: `/sign-in?redirect=${encodeURIComponent(nextPath)}`,
        "Cache-Control": "no-store",
      },
    });
  }

  const inspected = await inspectInvitationForSignedInUser(
    auth,
    env.DB,
    {
      id: sessionData.user.id,
      email: sessionData.user.email,
      emailVerified: Boolean(sessionData.user.emailVerified),
    },
    invitationId
  );

  if (!inspected.ok) {
    return htmlResponse(
      renderLayout({
        title: "Cannot accept invitation",
        subtitle: inspected.message,
        body: `<a class="btn btn-link secondary" href="/sign-in">Switch Account</a>`,
        script: "",
        nonce,
      }),
      nonce,
      inspected.status
    );
  }

  const inv = inspected.invitation;
  const body = `
    <dl class="meta">
      <dt>Company</dt>
      <dd>${escapeHtml(inv.companyName)}</dd>
      <dt>Invited Email (Verified)</dt>
      <dd><code>${escapeHtml(inv.email)}</code></dd>
      <dt>Assigned Business Role</dt>
      <dd><span class="badge">${escapeHtml(inv.businessRole)}</span></dd>
      <dt>Expires At</dt>
      <dd><code>${escapeHtml(inv.expiresAt)}</code></dd>
    </dl>
    <button type="button" class="btn" id="accept-btn">Accept Invitation &amp; Join Company</button>
    <a class="btn btn-link secondary" href="/sign-in">Switch Account</a>
  `;

  const script = `
    const invitationId = ${serializeInlineJson(inv.id)};
    const acceptBtn = document.getElementById("accept-btn");
    const statusMsg = document.getElementById("status-msg");

    acceptBtn.addEventListener("click", async () => {
      statusMsg.classList.add("hidden");
      acceptBtn.disabled = true;
      try {
        const res = await fetch("/accept-invitation", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ id: invitationId }),
          credentials: "same-origin",
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          statusMsg.className = "error";
          statusMsg.textContent = data.message || "Could not accept invitation.";
          statusMsg.classList.remove("hidden");
          acceptBtn.disabled = false;
          return;
        }
        statusMsg.className = "info";
        statusMsg.textContent = "Joined " + data.companyName + " as " + data.businessRole + ". You can now reconnect your MCP client and select this company.";
        statusMsg.classList.remove("hidden");
      } catch {
        statusMsg.className = "error";
        statusMsg.textContent = "Network error while accepting invitation.";
        statusMsg.classList.remove("hidden");
        acceptBtn.disabled = false;
      }
    });
  `;

  return htmlResponse(
    renderLayout({
      title: "Accept company invitation",
      subtitle: `Signed in as ${sessionData.user.email}. Confirm below to join this company workspace.`,
      body,
      script,
      nonce,
    }),
    nonce
  );
}

/**
 * Route GET/HEAD requests for `/sign-in`, `/select-organization`, `/consent`,
 * `/auth-error`, `/api/auth/error`, and GET/HEAD/POST requests for `/accept-invitation`.
 * Returns `null` for any other path so the main Worker fetch can continue routing.
 */
export async function handleAuthPageRequest(
  request: Request,
  env: AuthEnv,
  getAuth: () => AuthInstance
): Promise<Response | null> {
  const pathname = new URL(request.url).pathname;
  const isErrorPage =
    pathname === "/auth-error" || pathname === `${AUTH_BASE_PATH}/error`;
  if (
    pathname !== "/sign-in" &&
    pathname !== "/select-organization" &&
    pathname !== "/consent" &&
    pathname !== "/accept-invitation" &&
    !isErrorPage
  ) {
    return null;
  }

  const allowedMethods =
    pathname === "/accept-invitation" ? "GET, HEAD, POST" : "GET, HEAD";
  const isAllowedMethod =
    request.method === "GET" ||
    request.method === "HEAD" ||
    (pathname === "/accept-invitation" && request.method === "POST");

  if (!isAllowedMethod) {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: {
        Allow: allowedMethods,
        "Cache-Control": "no-store",
        Pragma: "no-cache",
      },
    });
  }

  let secret: string;
  try {
    secret = resolveAuthSecret(env);
  } catch {
    console.error("Auth page configuration error.");
    const errRes = configurationErrorHtmlResponse();
    return request.method === "HEAD"
      ? new Response(null, { status: errRes.status, headers: errRes.headers })
      : errRes;
  }

  const response =
    pathname === "/sign-in"
      ? await renderSignInPage(request, secret)
      : pathname === "/select-organization"
        ? await renderSelectOrganizationPage(request, env, secret, getAuth)
        : pathname === "/consent"
          ? await renderConsentPage(request, env, secret, getAuth)
          : pathname === "/accept-invitation"
            ? await handleAcceptInvitationPage(request, env, getAuth)
            : renderAuthErrorPage(request);

  if (request.method === "HEAD") {
    return new Response(null, {
      status: response.status,
      headers: response.headers,
    });
  }
  return response;
}
