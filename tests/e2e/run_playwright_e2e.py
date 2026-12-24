"""Real-browser Desktop & Mobile E2E tests across two distinct local origins (Site A -> Site B)."""

import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
PORT_A = 4175
PORT_B = 8890
URL_A = f"http://127.0.0.1:{PORT_A}"
URL_B = f"http://127.0.0.1:{PORT_B}"


def wait_ready(url: str, timeout_s: float = 25.0) -> None:
    deadline = time.time() + timeout_s
    last_err = None
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=2) as resp:
                if resp.status == 200:
                    return
        except Exception as err:  # noqa: BLE001
            last_err = err
        time.sleep(0.4)
    raise RuntimeError(f"Server not ready at {url}: {last_err}")


def run_e2e() -> None:
    env = {
        **os.environ,
        "APP_ENV": "local",
        "CATALOG_MODE": "fixture",
        "PORT_A": str(PORT_A),
        "PORT_B": str(PORT_B),
        "PGLITE_DATA_DIR": ":memory:",
        "LLM_ENABLED": "false",
        "DATABASE_URL": "",
        "CONTACT_CONFIG_SOURCE": "",
        "LLM_API_KEY": "",
        "SINGLE_AGENT_ENABLED": "false",
    }
    proc = subprocess.Popen(
        ["node", "--import", "tsx", "scripts/dev-local.ts"],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.DEVNULL,
    )

    try:
        wait_ready(f"{URL_B}/.netlify/functions/health-ready")
        wait_ready(f"{URL_A}/")

        with sync_playwright() as p:
            browser = p.chromium.launch()

            # ------------------------------------------------------------------
            # 1. DESKTOP (1280x800): Dual-origin CORS, variant selection, F5, retry, revoke, Zalo off
            # ------------------------------------------------------------------
            ctx1 = browser.new_context(viewport={"width": 1280, "height": 800})
            page = ctx1.new_page()

            api_calls = []
            forbidden_outbound = []

            def track_req(req):
                if URL_B in req.url:
                    api_calls.append((req.method, req.url, req.post_data))
                if "script.google.com" in req.url or "zalo.me" in req.url or "token-api.fpt.ai" in req.url:
                    forbidden_outbound.append((req.method, req.url))

            page.on("request", track_req)

            page.goto(URL_A, wait_until="networkidle")

            # Verify Site B status page works cleanly too
            b_page = ctx1.new_page()
            b_page.goto(URL_B, wait_until="networkidle")
            b_page.click("#btnReady")
            b_page.wait_for_function("document.querySelector('#healthOut').textContent.includes('ready')")
            b_page.close()

            # Select real G0 product #43159104220 and option "Đồng hồ + Remote" (152.150đ)
            page.goto(f"{URL_A}/#sp/43159104220", wait_until="networkidle")
            page.locator('#pdOpts [data-po="Đồng hồ + Remote"]').click()
            assert (
                page.locator('#pdOpts [data-po="Đồng hồ + Remote"]').get_attribute("aria-pressed")
                == "true"
            )

            # Open widget via launcher button and verify context bar reads exact variant
            page.locator(".luna-chat-launcher").click()
            assert page.locator("dialog.luna-chat-dialog[open]").is_visible()
            assert "Đồng hồ + Remote" in page.locator(".luna-context-bar").inner_text()

            # Ask price of current page context variant -> exact 152.150đ
            page.fill("#luna-chat-input", "Bản này giá bao nhiêu?")
            page.press("#luna-chat-input", "Enter")
            page.wait_for_function(
                "document.querySelector('.luna-chat-messages').textContent.includes('152.150')"
            )

            # Verify requests hit Site B cross-origin directly
            assert any(f"{URL_B}/.netlify/functions/sessions" in u for _, u, _ in api_calls)
            assert any(f"{URL_B}/.netlify/functions/chat" in u for _, u, _ in api_calls)

            # Search under 100k -> excludes 26294477380 charger (60k), shows study lamp cards
            page.fill("#luna-chat-input", "Tìm đèn học dưới 100k")
            page.click(".luna-chat-submit")
            page.wait_for_function(
                "document.querySelectorAll('.luna-card').length >= 2"
            )
            cards_text = page.locator(".luna-chat-messages").inner_text()
            assert "26294477380" not in cards_text and "Củ sạc" not in cards_text

            # F5 reload in same tab -> keeps sessionStorage token & transcript!
            token_before_f5 = page.evaluate(
                "Object.entries(sessionStorage).find(([k]) => k.startsWith('luna-chat-v3:'))?.[1]"
            )
            assert token_before_f5 and token_before_f5.startswith("luna_sess_")
            page.reload(wait_until="networkidle")
            token_after_f5 = page.evaluate(
                "Object.entries(sessionStorage).find(([k]) => k.startsWith('luna-chat-v3:'))?.[1]"
            )
            assert token_after_f5 == token_before_f5
            assert page.locator("dialog.luna-chat-dialog[open]").is_visible()

            # Ask "Mẫu thứ hai giá bao nhiêu?" after F5 -> uses persisted session & last_list_turn_id!
            page.fill("#luna-chat-input", "Mẫu thứ hai giá bao nhiêu?")
            page.click(".luna-chat-submit")
            page.wait_for_function(
                "document.querySelectorAll('.luna-msg--assistant').length >= 3"
            )

            # Case A multi-turn compare on live widget: under 200k with remote -> compare 1st & 2nd
            page.fill(
                "#luna-chat-input",
                "Tôi cần một chiếc đèn học dưới 200k, có remote, phù hợp với bàn nhỏ.",
            )
            page.click(".luna-chat-submit")
            page.wait_for_function(
                "document.querySelectorAll('.luna-msg--assistant').length >= 4"
            )
            page.fill(
                "#luna-chat-input",
                "So sánh mẫu thứ nhất và mẫu thứ hai theo giá và remote.",
            )
            page.click(".luna-chat-submit")
            page.wait_for_function(
                "document.querySelectorAll('.luna-msg--assistant').length >= 5"
            )
            last_compare_msg = page.locator(".luna-msg--assistant").last
            compare_text = last_compare_msg.inner_text()
            assert "85.000" in compare_text and "95.000" in compare_text
            assert "không có remote" not in compare_text.lower()
            assert last_compare_msg.locator(".luna-card").count() == 2
            # Clicking product card link updates #sp/ route on demo storefront cleanly
            first_cta_href = last_compare_msg.locator(".luna-card-cta").first.get_attribute("href")
            assert first_cta_href and first_cta_href.startswith("#sp/")
            last_compare_msg.locator(".luna-card-cta").first.click()
            page.wait_for_function("location.hash.startsWith('#sp/')")

            # Missing accessory info -> shows honest missing note + copyable question box
            page.fill(
                "#luna-chat-input",
                "Đèn 43159104220 bản Đồng hồ + Remote có kèm củ sạc không?",
            )
            page.click(".luna-chat-submit")
            page.wait_for_function(
                "document.querySelectorAll('.luna-msg--assistant').length >= 6"
            )
            missing_msg = page.locator(".luna-msg--assistant").last
            assert "chưa xác nhận" in missing_msg.inner_text().lower()
            assert missing_msg.locator(".luna-contact-draft").count() == 1

            # Zalo disabled: asking for human returns no_contact copyable summary with NO fake phone
            page.fill("#luna-chat-input", "Cho mình gặp nhân viên")
            page.click(".luna-chat-submit")
            page.wait_for_function(
                "document.querySelector('.luna-chat-messages').textContent.includes('chưa có số Zalo')"
            )
            assert page.locator("a.luna-btn-primary", has_text="Mở Zalo").count() == 0

            # Simulate transient network/503 error on /chat and verify Retry uses EXACT SAME client_message_id!
            chat_retry_ids = []
            fail_once = {"done": False}

            def intercept_chat(route):
                body = json.loads(route.request.post_data or "{}")
                chat_retry_ids.append(body.get("client_message_id"))
                if not fail_once["done"]:
                    fail_once["done"] = True
                    route.fulfill(
                        status=503,
                        headers={
                            "Content-Type": "application/json",
                            "Access-Control-Allow-Origin": URL_A,
                        },
                        body=json.dumps(
                            {
                                "request_id": "req-sim-503",
                                "code": "CATALOG_UNAVAILABLE",
                                "message": "Lỗi nguồn tạm thời để kiểm thử retry.",
                                "retryable": True,
                            }
                        ),
                    )
                else:
                    route.continue_()

            page.route(f"{URL_B}/.netlify/functions/chat", intercept_chat)
            page.fill("#luna-chat-input", "Tìm đèn ngủ")
            page.click(".luna-chat-submit")
            page.wait_for_selector(".luna-error-box button")
            # Site A cart button MUST remain completely functional even during chat 503 error!
            page.click("#stickyBuyBtn")
            assert "Giỏ hàng demo: 1" in page.locator("#cartCount").inner_text()

            # Click Retry -> must resend exact same client_message_id and succeed
            page.click(".luna-error-box button")
            page.wait_for_function(
                "document.querySelector('.luna-error-box') === null"
            )
            assert len(chat_retry_ids) == 2 and chat_retry_ids[0] == chat_retry_ids[1]
            page.unroute(f"{URL_B}/.netlify/functions/chat")

            # Keyboard accessibility: Escape closes dialog and restores focus to launcher!
            page.locator("#luna-chat-input").focus()
            page.keyboard.press("Escape")
            assert not page.locator("dialog.luna-chat-dialog[open]").is_visible()
            active_class = page.evaluate("document.activeElement?.className || ''")
            assert "luna-chat-launcher" in active_class

            # Re-open and test "Bắt đầu lại" (revoke session)
            page.locator(".luna-chat-launcher").click()
            old_token = token_before_f5
            page.locator("button", has_text="Bắt đầu lại").click()
            page.wait_for_function(
                "!Object.keys(sessionStorage).some((k) => k.startsWith('luna-chat-v3:'))"
            )
            # Verify old token is actually revoked server-side (401)!
            revoked_status = page.evaluate(
                """async ([urlB, tok]) => {
                    const r = await fetch(urlB + '/.netlify/functions/chat', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + tok },
                        body: JSON.stringify({ client_message_id: 'rev-check-1', message: 'Xin chào' })
                    });
                    return r.status;
                }""",
                [URL_B, old_token],
            )
            assert revoked_status == 401
            assert len(forbidden_outbound) == 0, f"Unexpected external requests: {forbidden_outbound}"

            ctx1.close()

            # ------------------------------------------------------------------
            # 2. INDEPENDENT TAB (separate context/sessionStorage) & MOBILE (390x844)
            # ------------------------------------------------------------------
            mobile_ctx = browser.new_context(
                viewport={"width": 390, "height": 844},
                has_touch=True,
                is_mobile=True,
            )
            m_page = mobile_ctx.new_page()
            m_page.goto(URL_A, wait_until="networkidle")

            # Verify fresh sessionStorage (no leakage from Desktop tab)
            has_old_session = m_page.evaluate(
                "Object.keys(sessionStorage).some((k) => k.startsWith('luna-chat-v3:'))"
            )
            assert not has_old_session

            # Verify launcher does NOT overlap mobile bottom sticky buy bar!
            fab_box = m_page.locator(".luna-chat-launcher").bounding_box()
            buy_box = m_page.locator("#mobileBuyBar").bounding_box()
            assert fab_box and buy_box
            assert fab_box["y"] + fab_box["height"] <= buy_box["y"] + 1, (
                f"Widget launcher overlaps mobile buy bar! fab={fab_box}, buy={buy_box}"
            )

            # Mobile buy button clickable without obstruction
            m_page.click("#stickyBuyBtn")
            assert "Giỏ hàng demo: 1" in m_page.locator("#cartCount").inner_text()

            # Open widget on mobile and complete a turn
            m_page.locator(".luna-chat-launcher").click()
            assert m_page.locator("dialog.luna-chat-dialog[open]").is_visible()
            m_page.locator(".luna-chip", has_text="Tìm đèn học dưới 150k").click()
            m_page.wait_for_function(
                "document.querySelectorAll('.luna-card').length >= 1"
            )
            # Feedback button works on mobile
            m_page.locator(".luna-fb-btn", has_text="Có").first.click()
            assert (
                m_page.locator(".luna-fb-btn", has_text="Có").first.get_attribute("aria-pressed")
                == "true"
            )

            mobile_ctx.close()
            browser.close()

        print("OK: Playwright Desktop (1280x800) & Mobile (390x844) dual-origin E2E PASSED!")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()


if __name__ == "__main__":
    try:
        run_e2e()
    except Exception as exc:  # noqa: BLE001
        print(f"E2E FAILED: {exc}", file=sys.stderr)
        sys.exit(1)
