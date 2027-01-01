# Playgama Playbook — {{GAME_NAME}}

- **Application ID**: `{{GAME_ID}}`
- **Archive**: `{{ARCHIVE_PATH}}`
- **Build Command**: `{{BUILD_COMMAND}}`

## Multi-Phase Approval Lifecycle
1. **Archive QA** (`get_archive_status`): unpacking + Bridge SDK checks (`PASSED` / `PROBLEM` / `FAILED`).
2. **Qualification** (`get_qualification_state`): sandbox page live, `contentCheck` (`WAITING` / `LOAD_FAILED` / `BAD_CONTENT_QUALITY` / `PASSED`).
3. **Catalog Moderation** (`get_submission_state` + `list_moderation_comments`): automatic handover once qualification targets are met (unless `verdictHandoverOff` is set), or human submission in the Playgama console.
4. **Catalog Live** (`get_publications`): `PLAYGAMA` publication `PUBLISHED`.

## Publish Sequence
1. Verify tests & build pass cleanly.
2. Call `start_archive_upload` with `{ applicationId: "{{GAME_ID}}", name, contentSize }`.
3. `PUT` the ZIP bytes to the returned `uploadUrl` with returned headers.
4. Call `confirm_archive_upload` and poll `get_archive_status` until `processing === "DONE"` and `state.status === "PASSED"`.
5. Call `get_submission_state` (`reviewType: "AUTO"`).
6. Call `send_playgama_catalog_update` with a concise player-facing `updateNote`.
7. Poll `get_publications` until `PUBLISHED`.
