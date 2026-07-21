# eagle-vector-large-db-switch-timeout-patch

Fixes a hardcoded 10-second timeout in Eagle's `ai-search` plugin that causes `switch-db-path` to fail on large libraries (~100k+ items), resulting in a persistent "Vector database error" and new/imported assets never getting embedded after a restart.

## Symptom
- Settings shows "Vector database error"
- New items added to your library never get AI-searchable
- Log shows: `Request timeout: POST /api/v1/admin/switch-db-path after 10s`

## Root cause
`modules/python-server.js` defaults `requestTimeout` to 10 seconds when spawning the Python backend. On large libraries, switching the FAISS DB path (which spins up 3 separate indexes > image/metadata/title) takes longer than that, so the request gets killed mid-operation.

## Fix
Replace `modules/python-server.js` in your plugin folder:

AppData\Roaming\Eagle\Plugins\ai-search\modules\python-server.js

with the patched version in this repo (forces a 300s timeout regardless of what the frontend passes in).

## Install
1. Fully quit Eagle (check Task Manager for lingering `python.exe`)
2. Back up your original `python-server.js` | `python-server.js.bak` is a-okay
3. Copy this repo's version over it
4. Relaunch and let it sync

## Note
This will get overwritten on plugin updates. so, reapply after each update
until it's fixed upstream.