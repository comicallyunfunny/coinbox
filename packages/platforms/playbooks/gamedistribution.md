# GameDistribution Playbook — {{GAME_NAME}}

- **Game ID**: `{{GAME_ID}}`
- **Public URL**: `{{GAME_URL}}`
- **Build Command**: `{{BUILD_COMMAND}}`
- **Archive**: `{{ARCHIVE_PATH}}`

## Build Requirements
- Include only the official GameDistribution HTML5 SDK (`https://html5.api.gamedistribution.com/main.min.js`).
- Call `DiagnosticsClient.disable()` if `SDK_GDPR_TRACKING` fires.
- Grant rewarded items strictly on `SDK_REWARDED_WATCH_COMPLETE`.
