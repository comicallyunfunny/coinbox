# Star Hopper (Example Web Game)

A minimal zero-dependency HTML5 Canvas game included with Coinbox so you can try the full workflow locally without touching your own repo.

## Included Files

- `index.html` — playable Star Hopper arcade starter (`Space` or tap to jump).
- `replay-sample.json` — sample anonymized replay trace illustrating a wave-2 drop-off at `00:18.4`.
- `patch-notes-sample.md` — Markdown before/after Patch Notes receipt with A/B delta and revert command.
- `patch-notes-sample.html` — standalone dark arcade/terminal HTML Patch Notes receipt.

## Quickstart

```bash
# Run example checks
cd examples/star-hopper && npm test && npm run build

# Register with Coinbox from the repo root
node ../../bin/coinbox.mjs init . --name "Star Hopper"
node ../../bin/coinbox.mjs targets --game star-hopper
```

Open `patch-notes-sample.html` in your browser to preview the sample before/after receipt.
