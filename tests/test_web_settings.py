"""Tests for the /account credential-capture settings page.

No network: the WorkOS code exchange and the BiblioCommons credential check are
injected fakes. Drives the routes through a Starlette TestClient (https base so
the Secure session cookies round-trip).
"""

from __future__ import annotations

import asyncio
from urllib.parse import parse_qs, urlparse

import httpx
import pytest
from starlette.applications import Starlette
from starlette.testclient import TestClient

import bibliocommons_mcp.server as srv
from bibliocommons_mcp.cache import TTLCache
from bibliocommons_mcp.credentials import InMemoryCredentialStore, UserCredentials
from bibliocommons_mcp.web_settings import (
    AccountSettings,
    WebSettingsConfig,
    WebSettingsConfigError,
    web_settings_from_env,
)

CFG = WebSettingsConfig(
    client_id="client_x",
    api_key="sk_test_x",
    public_base="https://getbiblio.app",
    session_secret="unit-secret",
)


# Browsers send Origin on form POSTs; the routes require it to match the site.
SITE_ORIGIN = {"origin": "https://getbiblio.app"}


def _make(
    store,
    *,
    exchange=None,
    validate=None,
    validate_raises=False,
    changed=None,
    headers=SITE_ORIGIN,
):
    async def _ex(code):
        return "user_42"

    async def _val(library, card, pin):
        if validate_raises:
            raise RuntimeError("bad creds")
        return None

    app = AccountSettings(
        CFG,
        store,
        exchange_code=exchange or _ex,
        validate_credentials=validate or _val,
        on_credentials_changed=changed,
    )
    return TestClient(
        Starlette(routes=app.routes), base_url="https://testserver", headers=headers
    )


def _authenticate(tc):
    """Run login → callback so the client holds a valid session cookie."""
    r = tc.get("/account/login", follow_redirects=False)
    assert r.status_code == 302
    loc = r.headers["location"]
    assert "/user_management/authorize" in loc
    assert "client_id=client_x" in loc
    state = parse_qs(urlparse(loc).query)["state"][0]
    r = tc.get(
        "/account/callback",
        params={"code": "abc", "state": state},
        follow_redirects=False,
    )
    assert r.status_code == 302 and r.headers["location"] == "/account"


def test_account_requires_login():
    tc = _make(InMemoryCredentialStore())
    r = tc.get("/account", follow_redirects=False)
    assert r.status_code == 302 and r.headers["location"] == "/account/login"


def test_login_redirects_to_workos_with_redirect_uri():
    tc = _make(InMemoryCredentialStore())
    r = tc.get("/account/login", follow_redirects=False)
    loc = r.headers["location"]
    assert "redirect_uri=https%3A%2F%2Fgetbiblio.app%2Faccount%2Fcallback" in loc
    assert "provider=authkit" in loc


def test_callback_bad_state_rejected():
    tc = _make(InMemoryCredentialStore())
    tc.get("/account/login", follow_redirects=False)  # sets a state cookie
    r = tc.get(
        "/account/callback",
        params={"code": "abc", "state": "not-the-state"},
        follow_redirects=False,
    )
    assert r.status_code == 400


def test_callback_then_form_renders():
    tc = _make(InMemoryCredentialStore())
    _authenticate(tc)
    r = tc.get("/account")
    assert r.status_code == 200
    assert "Connect your library card" in r.text
    assert "King County Library System" in r.text and "kcls" in r.text
    assert 'name="viewport"' in r.text
    assert r.headers["cache-control"] == "no-store"
    assert "frame-ancestors 'none'" in r.headers["content-security-policy"]


def test_save_validates_and_stores():
    store = InMemoryCredentialStore()
    changed = []
    tc = _make(store, changed=changed.append)
    _authenticate(tc)
    r = tc.post(
        "/account",
        data={
            "library": "seattle",
            "card": "12345",
            "pin": "6789",
            "default_pickup_branch": "Central",
        },
    )
    assert r.status_code == 200 and "Saved" in r.text
    creds = store.get("user_42")
    assert creds is not None
    assert creds.library == "seattle"
    assert creds.card == "12345" and creds.pin == "6789"
    assert creds.default_pickup_branch == "Central"
    assert changed == ["user_42"]


def test_save_rejects_bad_credentials():
    store = InMemoryCredentialStore()
    tc = _make(store, validate_raises=True)
    _authenticate(tc)
    r = tc.post("/account", data={"library": "seattle", "card": "x", "pin": "y"})
    assert r.status_code == 400
    assert store.get("user_42") is None  # nothing stored on failed validation


def test_save_requires_all_fields():
    store = InMemoryCredentialStore()
    tc = _make(store)
    _authenticate(tc)
    r = tc.post("/account", data={"library": "seattle", "card": "", "pin": ""})
    assert r.status_code == 400
    assert store.get("user_42") is None


def test_save_requires_session():
    """POST without a session cookie redirects to login, stores nothing."""
    store = InMemoryCredentialStore()
    tc = _make(store)
    r = tc.post(
        "/account",
        data={"library": "seattle", "card": "1", "pin": "2"},
        follow_redirects=False,
    )
    assert r.status_code == 302 and r.headers["location"] == "/account/login"
    assert store.get("user_42") is None


# ---- env factory ----


def test_env_disabled_without_api_key(monkeypatch):
    monkeypatch.setenv("WORKOS_CLIENT_ID", "client_x")
    monkeypatch.delenv("WORKOS_API_KEY", raising=False)
    assert web_settings_from_env() is None


def test_env_derives_public_base_from_resource(monkeypatch):
    monkeypatch.setenv("WORKOS_CLIENT_ID", "client_x")
    monkeypatch.setenv("WORKOS_API_KEY", "sk_test_x")
    monkeypatch.setenv("BIBLIOCOMMONS_MCP_RESOURCE", "https://getbiblio.app/mcp")
    monkeypatch.delenv("BIBLIOCOMMONS_MCP_PUBLIC_URL", raising=False)
    cfg = web_settings_from_env()
    assert cfg is not None
    assert cfg.public_base == "https://getbiblio.app"
    assert cfg.account_url == "https://getbiblio.app/account"
    assert cfg.redirect_uri == "https://getbiblio.app/account/callback"
    assert cfg.session_secret  # derived from api key


@pytest.mark.parametrize(
    "url",
    [
        "http://library.example",
        "https://user@library.example",
        "https://[",
        "https://library.example/path",
        "https://library.example?next=/other",
    ],
)
def test_invalid_browser_origin_rejected(monkeypatch, url):
    monkeypatch.setenv("WORKOS_CLIENT_ID", "client_x")
    monkeypatch.setenv("WORKOS_API_KEY", "sk_test_x")
    monkeypatch.setenv("BIBLIOCOMMONS_MCP_PUBLIC_URL", url)
    with pytest.raises(WebSettingsConfigError, match="HTTPS origin"):
        web_settings_from_env()


def test_env_missing_public_base_raises(monkeypatch):
    monkeypatch.setenv("WORKOS_CLIENT_ID", "client_x")
    monkeypatch.setenv("WORKOS_API_KEY", "sk_test_x")
    monkeypatch.delenv("BIBLIOCOMMONS_MCP_RESOURCE", raising=False)
    monkeypatch.delenv("BIBLIOCOMMONS_MCP_PUBLIC_URL", raising=False)
    with pytest.raises(WebSettingsConfigError, match="public origin"):
        web_settings_from_env()


FORM = {"library": "seattle", "card": "12345", "pin": "6789"}


def test_disconnect_forgets_only_browser_subject(monkeypatch):
    store = InMemoryCredentialStore()
    cache = TTLCache(ttl=300, maxsize=10)
    monkeypatch.setattr(srv, "_user_clients", cache)
    monkeypatch.setattr(srv, "_cred_store", store)
    monkeypatch.delenv("BIBLIOCOMMONS_MCP_SINGLE_USER", raising=False)
    tc = _make(store, changed=srv._forget_user_client)
    _authenticate(tc)
    other = UserCredentials(library="sfpl")
    store.put("another", other)
    cache.put("another", "another-session")
    cache.put("user_42", "old-session")
    saved = tc.post("/account", data={**FORM, "library": "kcls"})
    assert saved.history[0].status_code == 303
    assert 'action="/account/logout"' in saved.text
    assert cache.get("user_42") is None
    cache.put("user_42", "new-session")
    response = tc.post("/account/logout", data={"subject": "another"})
    assert response.status_code == 200 and "Card disconnected" in response.text
    assert store.get("user_42") is None
    assert cache.get("user_42") is None
    assert "bc_session" not in tc.cookies
    assert store.get("another") is other
    assert cache.get("another") == "another-session"
    with pytest.raises(srv.NotAuthenticatedError, match="No library account"):
        srv._ensure_user_client("user_42")


@pytest.mark.parametrize("disconnect", [True, False])
def test_pending_save_cannot_undo_disconnect_or_newer_save(disconnect):
    store = InMemoryCredentialStore()
    store.put("user_42", UserCredentials(library="sfpl"))
    changed = []

    async def exercise():
        async def validate(library, card, pin):
            # Complete the newer request while the first one awaits validation.
            if library == "seattle":
                if disconnect:
                    newer = await browser.post("/account/logout")
                    assert newer.status_code == 200
                else:
                    newer = await browser.post(
                        "/account", data={**FORM, "library": "kcls"}
                    )
                    assert newer.status_code == 303

        tc = _make(store, validate=validate, changed=changed.append)
        _authenticate(tc)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=tc.app),
            base_url=str(tc.base_url),
            cookies=dict(tc.cookies),
            headers=SITE_ORIGIN,
        ) as browser:
            return await browser.post("/account", data=FORM)

    stale = asyncio.run(exercise())
    assert stale.status_code == 409
    assert changed == ["user_42"]
    if disconnect:
        assert store.get("user_42") is None
    else:
        assert store.get("user_42").library == "kcls"


def test_disconnecting_requires_session_and_same_origin():
    store = InMemoryCredentialStore()
    changed = []
    tc = _make(store, changed=changed.append)
    creds = UserCredentials(library="kcls")
    store.put("user_42", creds)
    path = "/account/logout"
    assert tc.post(path, follow_redirects=False).status_code == 303
    _authenticate(tc)
    assert tc.get(path).status_code == 405
    assert tc.post(path, headers={"origin": "https://other.example"}).status_code == 403
    assert store.get("user_42") is creds
    assert not changed


def test_no_echo_and_failed_replacement_keeps_previous_card():
    async def validate(library, card, pin):
        if library != "kcls":
            raise ValueError(f"Failed to authenticate {card} {pin}")

    store = InMemoryCredentialStore()
    tc = _make(store, validate=validate)
    _authenticate(tc)
    saved = tc.post("/account", data={**FORM, "library": "kcls"})
    previous = store.get("user_42")
    failed = tc.post("/account", data=FORM)
    assert failed.status_code == 400 and "still connected" in failed.text
    assert store.get("user_42") is previous
    for page in (saved, failed, tc.get("/account")):
        assert FORM["card"] not in page.text
        assert FORM["pin"] not in page.text
        assert page.headers["cache-control"] == "no-store"


@pytest.mark.parametrize(
    "headers",
    [
        {},
        {"origin": "https://evil.example"},
        {"origin": "null"},
        {"referer": "https://evil.example/page"},
    ],
)
def test_save_rejects_cross_site_posts(headers):
    store = InMemoryCredentialStore()
    tc = _make(store, headers=headers)
    _authenticate(tc)
    r = tc.post("/account", data=FORM)
    assert r.status_code == 403
    assert store.get("user_42") is None


def test_save_accepts_same_site_referer_without_origin():
    store = InMemoryCredentialStore()
    tc = _make(store, headers={"referer": "https://getbiblio.app/account"})
    _authenticate(tc)
    r = tc.post("/account", data=FORM)
    assert r.status_code == 200
    assert store.get("user_42") is not None


@pytest.mark.parametrize(
    "library",
    [
        "evil.com/x?",
        "seattle.evil",
        "attacker.example#",
        "-seattle",
        "sea_ttle",
        "a" * 64,
    ],
)
def test_save_rejects_non_subdomain_library(library):
    seen = []

    async def _val(lib, card, pin):
        seen.append(lib)

    store = InMemoryCredentialStore()
    tc = _make(store, validate=_val)
    _authenticate(tc)
    r = tc.post("/account", data={**FORM, "library": library})
    assert r.status_code == 400
    assert seen == []
    assert store.get("user_42") is None


def test_save_lowercases_library():
    store = InMemoryCredentialStore()
    tc = _make(store)
    _authenticate(tc)
    r = tc.post("/account", data={**FORM, "library": " Seattle "})
    assert r.status_code == 200
    assert store.get("user_42").library == "seattle"


def test_logout_rejects_cross_site_post():
    tc = _make(InMemoryCredentialStore(), headers={"origin": "https://evil.example"})
    _authenticate(tc)
    r = tc.post("/account/logout", follow_redirects=False)
    assert r.status_code == 403


@pytest.mark.parametrize(
    ("public_base", "origin", "allowed"),
    [
        ("https://getbiblio.app:443", "https://getbiblio.app", True),
        ("https://getbiblio.app/", "https://GetBiblio.app", True),
        ("https://getbiblio.app:8443", "https://getbiblio.app:8443", True),
        ("https://getbiblio.app:8443", "https://getbiblio.app", False),
        ("https://getbiblio.app", "http://getbiblio.app", False),
    ],
)
def test_origin_check_normalizes_default_ports(public_base, origin, allowed):
    from dataclasses import replace

    store = InMemoryCredentialStore()

    async def _ex(code):
        return "user_42"

    async def _val(library, card, pin):
        return None

    app = AccountSettings(
        replace(CFG, public_base=public_base),
        store,
        exchange_code=_ex,
        validate_credentials=_val,
    )
    tc = TestClient(
        Starlette(routes=app.routes),
        base_url="https://testserver",
        headers={"origin": origin},
    )
    _authenticate(tc)
    r = tc.post("/account", data=FORM)
    assert (r.status_code == 200) is allowed
