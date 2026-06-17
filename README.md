# NotebookLM HTTP API Wrapper

This project wraps `notebooklm-kit` behind HTTP endpoints so other services can call it.

## Install dependencies
```bash
npm install
```

## Start

```bash
npm start
```

copy .env.example to .env and add your notebooklm auth token or cookies
cp .env.example .env


Server defaults:
- `HOST=127.0.0.1`
- `PORT=3000`

## Auth Setup

Use one option in `.env`:
- Recommended: `NOTEBOOKLM_AUTH_TOKEN` or `NOTEBOOKLM_COOKIES`
- Alternative: `GOOGLE_EMAIL` and `GOOGLE_PASSWORD` (may fail on SSO/2FA/challenge pages)

If Google login times out waiting for `input[type="password"]`, switch to token/cookies auth.

## Endpoints

### `GET /health`
Basic service and credential status.

### `POST /auth/connect`
Forces auth/connect and returns mapped auth errors.

### `GET /auth/status`
Shows which auth sources are currently available.

### `POST /auth/set-credentials`
One-time bootstrap endpoint. Saves credentials to `credentials.json` and connects immediately.

Request JSON:

```json
{
  "authToken": "your-token",
  "cookies": "cookie1=value1; cookie2=value2"
}
```

### `POST /auth/disconnect`
Disposes current SDK session.

### `POST /auth/clear-credentials`
Deletes saved `credentials.json` and disconnects.

### `POST /auth/bootstrap-playwright`
Automatic bootstrap with Playwright: logs in, extracts `authToken` + `cookies`, saves `credentials.json`, then connects.

`mode=manual` is recommended because Google may block automated email/password submission.

Request JSON:

```json
{
  "mode": "manual",
  "headless": false,
  "timeoutMs": 240000
}
```

For email/password mode:

```json
{
  "mode": "auto",
  "email": "you@gmail.com",
  "password": "your-password",
  "headless": false,
  "timeoutMs": 240000
}
```

Note: If Google shows "This browser or app may not be secure", switch to `mode=manual`.

### `GET /notebooks`
Returns NotebookLM notebooks list.

### `POST /notebooks`
Create notebook.

Request JSON:

```json
{
  "title": "My Research",
  "emoji": "books"
}
```

### `POST /content/generate`
End-to-end pipeline endpoint:
- Uses existing `notebookId` or creates a notebook
- Adds a source (`text`, `url`, or uploaded `file`)
- Generates requested outputs: `faq`, `quiz`, `flashcard`, `study_material`, `video`, `audio`

JSON request example:

```json
{
  "notebookTitle": "Physics Notes",
  "prompt": "Focus on important formulas and exam-level questions",
  "outputs": ["faq", "quiz", "flashcard", "study_material"],
  "source": {
    "type": "text",
    "title": "Chapter Summary",
    "text": "Your chapter notes..."
  },
  "waitForSourceReady": true,
  "waitForArtifacts": false
}
```

Multipart request example (`file` upload):

```bash
curl -i -X POST http://127.0.0.1:3000/content/generate \
  -F 'notebookTitle=Biology Notes' \
  -F 'prompt=Create exam prep materials' \
  -F 'outputs=["faq","quiz","flashcard","study_material","video"]' \
  -F 'waitForSourceReady=true' \
  -F 'waitForArtifacts=false' \
  -F 'file=@/absolute/path/to/your.pdf'
```

### `POST /artifacts/status`
Check generation status/details for artifact IDs.

```json
{
  "notebookId": "your-notebook-id",
  "artifactIds": ["artifact-id-1", "artifact-id-2"]
}
```

### `GET /jobs/:jobId`
Read locally saved generation job result/state from disk.
Job files are stored at `data/jobs/<jobId>.json`.

### `POST /workflow/notebook/init`
Create notebook once (optionally add source), optionally make it public, and return `notebookId` for future button-triggered artifact calls.

```json
{
  "notebookTitle": "Course XYZ",
  "makePublic": true,
  "waitForSourceReady": true,
  "source": {
    "type": "url",
    "url": "https://example.com/topic"
  },
  "webhookUrl": "https://your-service/callback"
}
```

### `POST /workflow/artifact/generate`
Generate one artifact on demand for an existing notebook (ideal for external service buttons).

Supported `type`: `faq`, `quiz`, `flashcard`, `study_material`, `video`, `audio`

```json
{
  "notebookId": "your-notebook-id",
  "type": "video",
  "prompt": "Create an engaging exam revision overview",
  "waitForReady": true,
  "makePublic": true,
  "webhookUrl": "https://your-service/callback"
}
```

Video special behavior:
- If NotebookLM video backend returns temporary `503 Service unavailable`, API now responds with `202 Accepted` and `status: queued_retry`.
- Background retries continue automatically.
- Check progress via `GET /jobs/:jobId` or receive final result/error on `webhookUrl`.

## Curl Examples

```bash
curl -s http://127.0.0.1:3000/health
```

```bash
curl -s -X POST http://127.0.0.1:3000/auth/connect
```

```bash
curl -s http://127.0.0.1:3000/auth/status
```

```bash
curl -s -X POST http://127.0.0.1:3000/auth/set-credentials \
  -H "Content-Type: application/json" \
  -d '{"authToken":"YOUR_TOKEN","cookies":"YOUR_COOKIE_HEADER"}'
```

```bash
curl -s -X POST http://127.0.0.1:3000/auth/bootstrap-playwright \
  -H "Content-Type: application/json" \
  -d '{"mode":"manual","headless":false,"timeoutMs":240000}'
```

```bash
curl -s http://127.0.0.1:3000/notebooks
```

```bash
curl -s -X POST http://127.0.0.1:3000/notebooks \
  -H "Content-Type: application/json" \
  -d '{"title":"My Research","emoji":"books"}'
```

```bash
curl -i -X POST http://127.0.0.1:3000/content/generate \
  -H "Content-Type: application/json" \
  -d '{
    "notebookTitle":"My Research",
    "prompt":"Create concise learning assets",
    "outputs":["faq","quiz","flashcard","study_material"],
    "source":{"type":"url","url":"https://example.com/article"},
    "waitForSourceReady":true,
    "waitForArtifacts":false
  }'
```

```bash
curl -s http://127.0.0.1:3000/jobs/YOUR_JOB_ID
```

```bash
curl -i -X POST http://127.0.0.1:3000/workflow/notebook/init \
  -H "Content-Type: application/json" \
  -d '{
    "notebookTitle":"My Course Notebook",
    "makePublic":true,
    "source":{"type":"text","title":"chapter-1","text":"your source content"},
    "webhookUrl":"https://your-service/callback"
  }'
```

```bash
curl -i -X POST http://127.0.0.1:3000/workflow/artifact/generate \
  -H "Content-Type: application/json" \
  -d '{
    "notebookId":"NOTEBOOK_ID_FROM_INIT",
    "type":"quiz",
    "prompt":"Create quiz for this source",
    "waitForReady":true,
    "makePublic":true,
    "webhookUrl":"https://your-service/callback"
  }'
```

## CLI Bootstrap

You can also bootstrap credentials from terminal:

```bash
npm run auth:bootstrap -- --mode manual
```

Auto mode with email/password:

```bash
npm run auth:bootstrap -- --mode auto --email "you@gmail.com" --password "your-password"
```

If you see `SAPISID not found in cookies`, clear stale state and retry manual bootstrap:

```bash
curl -s -X POST http://127.0.0.1:3000/auth/clear-credentials
rm -rf /Users/durgeshprajapat/Desktop/orion-notbooklm-project/.playwright-google-profile
curl -i -X POST http://127.0.0.1:3000/auth/bootstrap-playwright \
  -H "Content-Type: application/json" \
  -d '{"mode":"manual","headless":false,"timeoutMs":300000}'
```
