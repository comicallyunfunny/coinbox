# GX.games Playbook — {{GAME_NAME}}

- **Game ID**: `{{GAME_ID}}`
- **Publish URL**: `{{GAME_URL}}`
- **Internal / Unlisted Track**: `{{INTERNAL_TRACK_ID}}`
- **Public / Live Track**: `{{PUBLIC_TRACK_ID}}`
- **Build Command**: `{{BUILD_COMMAND}}`
- **Archive**: `{{ARCHIVE_PATH}}`

## Build Requirements
- Include no competing portal SDKs.
- Include `index.html`, `runner.json`, and `runner.js` at archive root (leading semicolon in `runner.js`).
- Versions use 4-part format (`x.x.x.x`).

## Review Gate
- GX.games supports direct Unlisted → Live publishing with **no approval queue and no rejection gate** (`watchEnabled: false`).

## Sign-In
- Use your Opera **email and password** inside the sign-in window (do not use "Continue with Google", which Google blocks in automated browser windows).
- If your Opera account was created via Google, add an Opera password in your normal browser at `https://auth.opera.com/account/edit-profile/security`.
