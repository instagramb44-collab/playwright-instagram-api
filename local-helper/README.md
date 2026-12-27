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
3. Run `install.ps1` once. This registers the `reeldata-helper://` protocol for your Windows user.
4. In ReelData, click **Start Official Instagram Connection**. If Windows asks whether to open ReelData Local Helper, allow it.
5. Paste the one-time pairing code shown in ReelData into the helper window.
6. Sign in on the official Instagram page in the opened Chrome window, including OTP/security prompts.
7. Return to the helper window and press Enter. The session is transferred over HTTPS; ReelData detects completion and refreshes status automatically.
8. The helper saves a separate worker token locally and starts the Fast worker. It uses the existing `.ig-fast-profile` folder under `Desktop\\instagram-reel-research` when that folder exists; otherwise it uses its dedicated `.reeldata\\instagram-chrome` profile.
9. Leave the helper window open while Fast tasks are running. It extracts Reels sequentially in local Chrome, saves each outcome to a local checkpoint, and uploads each batch of five outcomes to the existing SaaS task. A final batch can contain fewer than five.
10. To resume later, run `node local-helper/connect.js` again without a pairing code. The helper reuses its saved worker token and resumes unacknowledged results and pending Fast items. It does not ask you to sign in again unless Instagram has expired the local Chrome session.

## Security
- The pairing code is random, expires after five minutes, and is single-use.
- Only Instagram-domain cookies and origins are accepted by the backend.
- The backend encrypts the received Playwright storage state using the existing Instagram session vault.
- The helper never prints cookies or storage state.
- The Chrome profile remains on this PC for later local reuse.
- The helper token is separate from Instagram cookies. It is protected on this Windows user account using Windows DPAPI before being written locally; only its SHA-256 hash is stored in the Sessions database. Disconnecting Instagram revokes the helper token.
- Results are checkpointed locally after every Reel. The helper uploads a batch when five outcomes are ready; interrupted batches remain on the PC and are retried on restart.

## Important
- This is an unsigned PowerShell/Node helper, not a signed installer. Windows may show a security prompt; only run it from your own checked-out ReelData repository.
- The PC must be on and the helper must be running while local Fast extraction is active. If it closes, unfinished leases return to the pending queue after expiry; completed local checkpoints are retained for retry.
- Instagram can invalidate sessions or present additional security checks.
- This helper does not bypass Instagram restrictions and does not guarantee every account can be used for automated collection.