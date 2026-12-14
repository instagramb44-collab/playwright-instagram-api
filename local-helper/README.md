# ReelData Local Instagram Helper (Windows)

This helper opens the real Instagram website in a dedicated Chrome profile on the user's Windows PC. It does not use Instagram's API and does not ask for Instagram credentials in the terminal.

## Requirements
- Windows 10/11
- Node.js 20+
- Google Chrome
- Backend pairing endpoints from this branch
- The SQL migration in `migrations/instagram_local_pairings.sql` applied to the **reeldata-sessions** Supabase project

## One-time installation
1. Keep the backend repository in a stable folder on your Windows PC.
2. Open PowerShell in the repository's `local-helper` folder.
3. Run `.install.ps1` once. This registers the `reeldata-helper://` protocol for your Windows user.
4. In ReelData, click **Start Official Instagram Connection**. If Windows asks whether to open ReelData Local Helper, allow it.
5. Paste the one-time pairing code shown in ReelData into the helper window.
6. Sign in on the official Instagram page in the opened Chrome window, including OTP/security prompts.
7. Return to the helper window and press Enter. The session is transferred over HTTPS; ReelData detects completion and refreshes status automatically.

## Security
- The pairing code is random, expires after five minutes, and is single-use.
- Only Instagram-domain cookies and origins are accepted by the backend.
- The backend encrypts the received Playwright storage state using the existing Instagram session vault.
- The helper never prints cookies or storage state.
- The dedicated Chrome profile remains on this PC for later local reuse.

## Important
- This is an unsigned PowerShell/Node helper, not a signed installer. Windows may show a security prompt; only run it from your own checked-out ReelData repository.
- The PC must be on and the helper must be running during login/transfer.
- Instagram can invalidate sessions or present additional security checks.
- This helper does not bypass Instagram restrictions and does not guarantee every account can be used for automated collection.