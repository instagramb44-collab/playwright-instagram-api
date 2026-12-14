# ReelData Local Instagram Helper (Windows)

This helper opens the real Instagram website in a dedicated Chrome profile on the user's Windows PC. It does not use Instagram's API and does not ask for Instagram credentials in the terminal.

## Requirements
- Windows 10/11
- Node.js 20+
- Google Chrome
- The ReelData backend branch with local-helper pairing endpoints
- The SQL migration in `migrations/instagram_local_pairings.sql` applied to the **reeldata-sessions** Supabase project

## Run
1. In ReelData, start a local-helper pairing (the frontend pairing action will provide a one-time code).
2. From the backend repository root, run:

   ```powershell
   node local-helper/connect.js YOUR_ONE_TIME_PAIRING_CODE
   ```

3. Sign in on the official Instagram page in the opened Chrome window, including OTP/security prompts.
4. Return to the terminal and press Enter. The helper sends the Playwright storage state over HTTPS.
5. The backend consumes the one-time code and encrypts the session using the existing Instagram session vault.

The pairing code expires after five minutes and can be used once. Do not share it. The helper never prints cookies or storage state.

## Important
- This first version is a command-line helper, not yet a signed Windows installer or custom-protocol auto-launcher. A website cannot silently start a local executable. Automatic one-click launch requires installing and registering a signed helper app.
- Keep the PC and helper running until transfer completes.
- Instagram can invalidate sessions or present additional security checks.
