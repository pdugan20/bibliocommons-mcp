"""Browser settings page (`/account`) for capturing per-user library credentials.

In multi-user mode the WorkOS bearer token used by an MCP client proves *who*
the user is — it doesn't carry their library card/PIN. This module serves a
small web page where a user logs in with WorkOS in a browser and enters their
library + card + PIN, which is validated against BiblioCommons and stored in
the per-user store keyed on the same WorkOS subject the token verifier uses.

Why a web page (not MCP elicitation): the PIN goes straight to this server over
TLS, never through chat. Per the per-session model the store is
in-memory and the raw PIN is never persisted to disk.

Enabled only when WorkOS is configured *with an API key* (browser code exchange
needs the confidential client secret) — see web_settings_from_env(). The token
verifier (auth.py) still needs no secret; only this page does.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import html
import json
import logging
import os
import re
import secrets
import time
import urllib.parse
from dataclasses import dataclass

import anyio
import httpx
from starlette.responses import HTMLResponse, PlainTextResponse, RedirectResponse
from starlette.routing import Route

from .client import Client
from .credentials import CredentialStore, UserCredentials

logger = logging.getLogger(__name__)

_STATE_MAX_AGE = 600  # seconds a login attempt's state stays valid

# BiblioCommons library subdomains, e.g. "seattle" or "sfpl". The value becomes
# the host in https://{library}.bibliocommons.com, so anything else is rejected.
_LIBRARY_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")


def _origin_of(url: str) -> str | None:
    """Serialize a URL's origin the way browsers do, dropping a default port."""
    parts = urllib.parse.urlsplit(url)
    scheme = parts.scheme.lower()
    try:
        host, port = parts.hostname, parts.port
    except ValueError:
        return None
    if not scheme or not host:
        return None
    if port is None or (scheme, port) in {("https", 443), ("http", 80)}:
        return f"{scheme}://{host}"
    return f"{scheme}://{host}:{port}"


class WebSettingsConfigError(RuntimeError):
    """Account settings page is half-configured (e.g. no public URL)."""


@dataclass
class WebSettingsConfig:
    client_id: str
    api_key: str
    public_base: str  # external origin, e.g. https://getbiblio.app
    api_base: str = "https://api.workos.com"
    session_secret: str = ""
    session_max_age: int = 3600
    cookie_secure: bool = True

    @property
    def account_url(self) -> str:
        return f"{self.public_base.rstrip('/')}/account"

    @property
    def redirect_uri(self) -> str:
        return f"{self.account_url}/callback"


def web_settings_from_env() -> WebSettingsConfig | None:
    """Build config from env, or None if the page isn't configured.

    Enabled when WORKOS_CLIENT_ID + WORKOS_API_KEY are both set (the API key is
    the confidential secret needed for the browser code exchange). Requires a
    public origin: BIBLIOCOMMONS_MCP_PUBLIC_URL, or derived from
    BIBLIOCOMMONS_MCP_RESOURCE (stripping a trailing /mcp). The cookie-signing
    secret defaults to a value derived from the API key so sessions are stable
    across restarts without an extra env var.
    """
    client_id = os.environ.get("WORKOS_CLIENT_ID")
    api_key = os.environ.get("WORKOS_API_KEY")
    if not (client_id and api_key):
        return None

    public_base = os.environ.get("BIBLIOCOMMONS_MCP_PUBLIC_URL")
    if not public_base:
        resource = os.environ.get("BIBLIOCOMMONS_MCP_RESOURCE", "")
        if resource.endswith("/mcp"):
            public_base = resource[: -len("/mcp")]
    if not public_base:
        raise WebSettingsConfigError(
            "account settings page needs a public origin: set "
            "BIBLIOCOMMONS_MCP_PUBLIC_URL (e.g. https://getbiblio.app) or a "
            "BIBLIOCOMMONS_MCP_RESOURCE ending in /mcp."
        )
    try:
        public = urllib.parse.urlsplit(public_base)
        valid = (
            public.scheme == "https"
            and public.hostname
            and public.username is None
            and public.path in {"", "/"}
            and not public.query
            and not public.fragment
            and _origin_of(public_base)
            and not re.search(r"[\\\s?#]", public_base)
        )
    except ValueError:
        valid = False
    if not valid:
        raise WebSettingsConfigError(
            "The public origin for browser setup must be an HTTPS origin."
        )
    session_secret = (
        os.environ.get("WEB_SESSION_SECRET")
        or hashlib.sha256(api_key.encode()).hexdigest()
    )
    return WebSettingsConfig(
        client_id=client_id,
        api_key=api_key,
        public_base=public_base,
        api_base=os.environ.get("WORKOS_API_BASE", "https://api.workos.com"),
        session_secret=session_secret,
    )


# ---- tiny stdlib-only signed token (avoids an itsdangerous dependency) ----


def _b64e(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def _b64d(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _sign(secret: str, data: str, *, salt: str = "") -> str:
    body = _b64e(json.dumps({"d": data, "t": int(time.time())}).encode())
    sig = _b64e(
        hmac.new(secret.encode(), (salt + body).encode(), hashlib.sha256).digest()
    )
    return f"{body}.{sig}"


def _unsign(secret: str, token: str, *, max_age: int, salt: str = "") -> str | None:
    try:
        body, sig = token.split(".", 1)
        expected = _b64e(
            hmac.new(secret.encode(), (salt + body).encode(), hashlib.sha256).digest()
        )
        if not hmac.compare_digest(sig, expected):
            return None
        payload = json.loads(_b64d(body))
        if int(time.time()) - int(payload["t"]) > max_age:
            return None
        return payload["d"]
    except Exception:
        return None


class AccountSettings:
    """Starlette routes for the `/account` credential-capture flow.

    ``exchange_code`` and ``validate_credentials`` are injectable for testing;
    the defaults call WorkOS and BiblioCommons respectively.
    """

    def __init__(
        self,
        cfg: WebSettingsConfig,
        store: CredentialStore,
        *,
        exchange_code=None,
        validate_credentials=None,
        on_credentials_changed=None,
    ) -> None:
        self.cfg = cfg
        self.store = store
        self._exchange = exchange_code or self._default_exchange
        self._validate = validate_credentials or self._default_validate
        self._on_credentials_changed = on_credentials_changed
        self._pending_saves: dict[str, object] = {}

    @property
    def routes(self) -> list[Route]:
        return [
            Route("/account/login", self.login, methods=["GET"]),
            Route("/account/callback", self.callback, methods=["GET"]),
            Route("/account", self.account, methods=["GET", "POST"]),
            Route("/account/logout", self.logout, methods=["POST"]),
        ]

    # --- default integrations ---

    async def _default_exchange(self, code: str) -> str:
        async with httpx.AsyncClient(timeout=15) as client:
            r = await client.post(
                f"{self.cfg.api_base}/user_management/authenticate",
                json={
                    "client_id": self.cfg.client_id,
                    "client_secret": self.cfg.api_key,
                    "grant_type": "authorization_code",
                    "code": code,
                },
            )
            r.raise_for_status()
            return r.json()["user"]["id"]

    async def _default_validate(self, library: str, card: str, pin: str) -> None:
        # Client.authenticate is blocking + network; run off the event loop.
        def _do() -> None:
            Client(library).authenticate(card, pin)

        await anyio.to_thread.run_sync(_do)

    # --- helpers ---

    def _set_cookie(self, resp, name: str, value: str, max_age: int) -> None:
        resp.set_cookie(
            name,
            value,
            max_age=max_age,
            httponly=True,
            secure=self.cfg.cookie_secure,
            samesite="lax",
            path="/account",
        )

    def _session_subject(self, request) -> str | None:
        cookie = request.cookies.get("bc_session")
        if not cookie:
            return None
        return _unsign(
            self.cfg.session_secret, cookie, max_age=self.cfg.session_max_age
        )

    def _is_same_origin(self, request) -> bool:
        """Whether a state-changing request came from this site's own pages.

        Browsers send Origin on form POSTs; Referer is the fallback. A request
        carrying neither is rejected, which blocks cross-site form submission
        even where SameSite=Lax cookies would be attached.
        """
        expected = _origin_of(self.cfg.public_base)
        origin = request.headers.get("origin")
        if origin:
            return origin.lower() == expected
        referer = request.headers.get("referer")
        return bool(referer) and _origin_of(referer) == expected

    def _forbidden(self):
        return PlainTextResponse(
            "This form must be submitted from the account page.", status_code=403
        )

    async def _invalidate_client(self, subject: str) -> None:
        if self._on_credentials_changed is not None:
            # The callback can wait for an in-flight login in another thread.
            await anyio.to_thread.run_sync(self._on_credentials_changed, subject)

    # --- handlers ---

    async def login(self, request):
        state = secrets.token_urlsafe(16)
        params = urllib.parse.urlencode(
            {
                "response_type": "code",
                "client_id": self.cfg.client_id,
                "redirect_uri": self.cfg.redirect_uri,
                "provider": "authkit",
                "state": state,
            }
        )
        resp = RedirectResponse(
            f"{self.cfg.api_base}/user_management/authorize?{params}", status_code=302
        )
        self._set_cookie(
            resp, "bc_state", _sign(self.cfg.session_secret, state, salt="state"), 600
        )
        return resp

    async def callback(self, request):
        code = request.query_params.get("code")
        state = request.query_params.get("state")
        cookie = request.cookies.get("bc_state")
        expected = (
            _unsign(
                self.cfg.session_secret, cookie, max_age=_STATE_MAX_AGE, salt="state"
            )
            if cookie
            else None
        )
        if not code or not state or state != expected:
            return PlainTextResponse(
                "Login link expired or invalid. Start again from /account.",
                status_code=400,
            )
        try:
            subject = await self._exchange(code)
        except Exception:
            logger.warning("WorkOS code exchange failed")
            return PlainTextResponse(
                "Sign-in failed. Please try again.", status_code=400
            )
        resp = RedirectResponse("/account", status_code=302)
        self._set_cookie(
            resp,
            "bc_session",
            _sign(self.cfg.session_secret, subject),
            self.cfg.session_max_age,
        )
        resp.delete_cookie("bc_state", path="/account")
        return resp

    async def account(self, request):
        subject = self._session_subject(request)
        if not subject:
            return RedirectResponse("/account/login", status_code=302)

        if request.method != "POST":
            return _page(configured=self.store.get(subject) is not None)
        if not self._is_same_origin(request):
            return self._forbidden()

        # A disconnect or newer submission supersedes this request while we
        # await the form or the library. Never hold a lock across those awaits.
        attempt = object()
        self._pending_saves[subject] = attempt
        try:
            form = await request.form()
            configured = self.store.get(subject) is not None
            library = (form.get("library") or "").strip().lower()
            card = (form.get("card") or "").strip()
            pin = (form.get("pin") or "").strip()
            if not (library and card and pin):
                return _page(
                    configured=configured,
                    error="Library, card number, and PIN are all required.",
                )
            if not _LIBRARY_RE.fullmatch(library):
                return _page(
                    configured=configured,
                    error="Enter only the library subdomain, such as kcls or seattle.",
                )
            try:
                await self._validate(library, card, pin)
            except Exception:
                return _page(
                    configured=self.store.get(subject) is not None,
                    error="Could not sign in. Check the library, card number and PIN.",
                )
            if self._pending_saves.get(subject) is not attempt:
                return PlainTextResponse(
                    "Account settings changed. Reopen the account page.",
                    status_code=409,
                )
            self.store.put(
                subject,
                UserCredentials(
                    library=library,
                    card=card,
                    pin=pin,
                    default_pickup_branch=(form.get("default_pickup_branch") or None),
                    default_format=(form.get("default_format") or None),
                    digital_notification_email=(
                        form.get("digital_notification_email") or None
                    ),
                ),
            )
            await self._invalidate_client(subject)
            # Refreshing the page must not replay a credential submission.
            return RedirectResponse("/account", status_code=303)
        finally:
            if self._pending_saves.get(subject) is attempt:
                del self._pending_saves[subject]

    async def logout(self, request):
        if not self._is_same_origin(request):
            return self._forbidden()
        subject = self._session_subject(request)
        if not subject:
            return RedirectResponse("/account/login", status_code=303)
        self._pending_saves.pop(subject, None)
        self.store.delete(subject)
        await self._invalidate_client(subject)
        resp = _page(disconnected=True)
        resp.delete_cookie("bc_session", path="/account")
        resp.delete_cookie("bc_state", path="/account")
        return resp


_CARD_FORM = """
<form method="post" action="/account" autocomplete="off">
 <label for="library">Library subdomain</label>
 <input id="library" name="library" autocapitalize="none" spellcheck="false"
        aria-describedby="hint" placeholder="kcls" required>
 <small id="hint">Use <b>kcls</b> for King County Library System or
 <b>seattle</b> for Seattle Public Library. For other libraries, enter the
 part before .bibliocommons.com.</small>
 <label for="card">Library card number</label>
 <input id="card" name="card" type="password" inputmode="numeric" required>
 <label for="pin">PIN</label>
 <input id="pin" name="pin" type="password" required>
 <details>
  <summary>Optional pickup and email settings</summary>
  <label for="branch">Default pickup branch</label>
  <input id="branch" name="default_pickup_branch" placeholder="Branch name or code">
  <label for="email">Email for digital hold notifications</label>
  <input id="email" name="digital_notification_email" type="email">
 </details>
 <button type="submit">Connect card</button>
</form>
"""

_STYLE = """
* { box-sizing:border-box }
body { margin:0; color:#142f36; background:#f2f5f3; font:1rem/1.5 system-ui,sans-serif }
main { margin:clamp(1rem,6vw,4rem) auto; padding:0 1rem; max-width:31rem }
article { padding:clamp(1rem,5vw,2rem); border:1px solid #d6e2dd; border-radius:1rem;
          background:white }
header { color:#11675a; font-weight:750; margin-bottom:.85rem }
h1 { font-size:1.6rem; line-height:1.2; margin:0 }
p,small,footer { color:#435c61 }
label,small { display:block }
label { margin:1rem 0 .4rem; font-weight:600 }
small,footer { font-size:.9rem; margin-top:.5rem }
input,button { width:100%; min-height:3rem; font:inherit; border-radius:.6rem;
               border:1px solid #809994; padding:.65rem .75rem }
button { background:#0b6658; color:white; border:none; font-weight:650; cursor:pointer }
summary,a { font-weight:600; color:#0b6658; cursor:pointer }
summary { padding:.85rem 0 }
details { margin:.45rem 0 }
details[open] { margin-bottom:1.25rem }
:focus-visible { outline:3px solid #216cc4; outline-offset:3px }
.disconnect { background:white; color:#962919; border:1px solid #d0acaa }
.error { color:#962919; background:#fff2ef; padding:.75rem; border-radius:.5rem }
"""


def _page(
    *, error: str = "", configured: bool = False, disconnected: bool = False
) -> HTMLResponse:
    """Render only fixed copy and validation messages, never stored form values."""
    if disconnected:
        title = "Card disconnected"
        body = """
<p>This connector has forgotten your card. Your library holds and loans are
unchanged.</p>
<a href="/account">Connect another card</a>"""
    elif configured:
        title = "Library card connected"
        message = (
            "Your previous card is still connected."
            if error
            else "Saved. Return to your chat and try your request again."
        )
        body = f"""
<p>{message}</p>
<details{" open" if error else ""}><summary>Replace card or update settings</summary>
<p>Enter all details again to replace your current settings.</p>
{_CARD_FORM}
</details>
<form method="post" action="/account/logout">
 <button class="disconnect" type="submit">Disconnect card and sign out</button>
</form>"""
    else:
        title = "Connect your library card"
        body = f"""
<p>Enter your details here in the browser. Never send your card number or
PIN in chat.</p>
{_CARD_FORM}"""
    if error:
        body = f'<p role="alert" class="error">{html.escape(error)}</p>' + body
    if not disconnected:
        body += """
<footer>This connector stores your details in memory until you disconnect or
the server restarts. Closing this tab keeps your card connected.</footer>"""
    return HTMLResponse(
        f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title} · getbiblio</title>
<style>{_STYLE}</style></head>
<body><main><header>getbiblio</header><article>
<h1>{title}</h1>{body}
</article></main></body></html>""",
        status_code=400 if error else 200,
        headers={
            "Cache-Control": "no-store",
            "Referrer-Policy": "same-origin",
            "Content-Security-Policy": (
                "default-src 'none'; style-src 'unsafe-inline'; "
                "form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
            ),
        },
    )


def register_account_routes(mcp, cfg: WebSettingsConfig, store: CredentialStore, **kw):
    """Register the /account routes on an MCPServer instance's HTTP app."""
    app = AccountSettings(cfg, store, **kw)
    for route in app.routes:
        mcp.custom_route(route.path, methods=list(route.methods or ["GET"]))(
            route.endpoint
        )
    return app
