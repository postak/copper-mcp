# copper-mcp

MCP server for the [Copper CRM](https://www.copper.com/) API. Search contacts, log activities, manage opportunities, and query companies.
This implementation starts from the work of dazanzan https://github.com/dazanza/copper-mcp and has evolved using vibe coding to provide a richer feature set:
1. Add support for HTTP Streaming (Server-Sent Events) transport
2. Add support for Google OAuth authentication
3. Extended the MCP tools to reduce the number of LLM calls and increase the response fidelity.

## Tools

| Tool | Description |
|------|-------------|
| `search_people` | Search Copper contacts by name, email, or phone. |
| `get_person` | Get full details of a Copper contact by their ID. |
| `create_person` | Create a new person (contact) in Copper CRM. |
| `update_person` | Update an existing person in Copper CRM. |
| `search_companies` | Search Copper companies by name. |
| `list_activity_types` | List available activity types (Note, Meeting, Phone Call, etc.). |
| `create_activity` | Log an activity against a Copper person or company. |
| `list_opportunities` | Search deals/opportunities. |
| `summarize_opportunities` | Aggregate deals by stage, status, or owner — full dataset, no pagination needed. |
| `get_pipeline_funnel` | Funnel view for a pipeline with per-stage metrics and YTD won/lost summary. |
| `get_stale_opportunities` | Find open deals not updated in the last N days. |
| `list_activities` | Search activities with resolved parent names and filters. |
| list_pipelines | List all pipelines with their stages and IDs. |

## Running as Stdio server

1. Install dependencies:
   ```bash
   npm install
   ```

2. Copy `.env.example` to `.env` and fill in your credentials:
   ```bash
   cp .env.example .env
   ```

   Required environment variables:
   - `COPPER_API_KEY` - Your Copper API key
   - `COPPER_USER_EMAIL` - Your Copper account email

### Example of usage as an MCP server for Claude Code running locally

Add to your Claude Code MCP config (`~/.claude.json`):

```json
{
  "mcpServers": {
    "copper-crm": {
      "command": "node",
      "args": ["/path/to/copper-mcp/server.js"],
      "env": {
        "COPPER_API_KEY": "your-api-key",
        "COPPER_USER_EMAIL": "your-email",
      }
    }
  }
}
```

## Running as SSE (Streaming tramite HTTP)

The server supports running as a standalone HTTP server with SSE (Server-Sent Events) transport in addition to the default `stdio` transport.

### 1. Start the Server

To start the server in SSE mode, run:
```bash
npm run sse
```

Or manually:
```bash
node server.js --sse --port 3000
```

By default, the server listens on port `3000` (or the port defined by the `PORT` environment variable).

#### Running without authentication
If you want to run the server in SSE mode without setting up OAuth, you can pass the `--no-auth` flag. In this mode, the requirements for `COPPER_GOOGLE_CLIENT_ID`, `COPPER_GOOGLE_CLIENT_SECRET`, and `COPPER_JWT_SECRET` are bypassed, and access control checks are disabled:

```bash
node server.js --sse --no-auth
```

For safety, `--no-auth` mode:
- listens on `127.0.0.1` only, so other hosts on the network cannot reach it;
- refuses requests whose `Host` header is not localhost (DNS-rebinding protection);
- refuses to start when `NODE_ENV=production` or on Cloud Run (`K_SERVICE` set).

### Optional OAuth settings

| Variable | Default | Purpose |
|---|---|---|
| `COPPER_ALLOWED_DOMAIN` | (none) | Google Workspace domains, comma-separated (for example `example.com` or `example.com,example.org`). Accounts outside them are refused. |
| `COPPER_ALLOWED_REDIRECT_URIS` | (none) | Comma-separated exact redirect URIs that clients may register, in addition to Claude's callbacks (`https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback`) and `http` loopback addresses. |
| `COPPER_MAX_SESSION_DAYS` | `30` | Absolute session lifetime. After it, refresh stops working and the user must sign in again. |
| `COPPER_MAX_SSE_SESSIONS` | `100` | Maximum number of open SSE sessions (each user can have at most 5). |

In `gcloud run deploy --set-env-vars` the comma separates variables. To pass several domains, change the separator with `^;^`, as the deploy command below does: `--set-env-vars="^;^NODE_ENV=production;COPPER_ALLOWED_DOMAIN=example.com,example.org"`.

How sign-in is protected:
- Dynamic client registration accepts only the redirect URIs above. The `client_id` is a signed copy of the registration, so it survives restarts and cannot be invented.
- A Claude connector configured by hand (for example a Team connector whose Advanced settings hold the Google OAuth Client ID) is also accepted: a `client_id` equal to `COPPER_GOOGLE_CLIENT_ID` is treated as a public client limited to Claude's callbacks.
- For redirect URIs other than Claude's callbacks, the server shows a consent page that names the client and the host that receives the code.
- Each sign-in is bound to the browser that started it with a cookie.
- Google is asked for offline access (`prompt=consent`), and the Google refresh token is stored encrypted in the server's refresh token. On every refresh the server checks the user with Google, so a suspended account or a revoked app stops working at the next refresh.
- Refresh tokens are single-use, and `/revoke` revokes the token and the related Google grant.

### 2. Configure in Client

- **Streamable HTTP** (Recommended / modern MCP protocol):
  - SSE Endpoint: `http://localhost:3000/mcp`
- **Deprecated HTTP + SSE** (For older clients):
  - SSE Endpoint: `http://localhost:3000/sse`
  - Message Endpoint: `http://localhost:3000/messages`

## Deploy to Cloud Run

### Prerequisites

```bash
gcloud auth login
gcloud config set project YOUR_PROJECT_ID
```
### 1. Create Oauth Client in Google Cloud Console

### Google OAuth setup

Create an OAuth 2.0 client in **Google Cloud Console → API & Services → Credentials**:
- Type: **Web application**
- Consent screen: set to **Internal** (restricts access to your Workspace domain)
- Authorized redirect URI: `https://<cloud-run-url>/google/callback`

get `client_id` and `client_secret` to use below with secret manager.

### 2. Create secrets in Secret Manager

```bash
echo -n "your-copper-api-key"    | gcloud secrets create COPPER_API_KEY    --data-file=-
echo -n "your-copper-email"      | gcloud secrets create COPPER_USER_EMAIL  --data-file=-
echo -n "your-google-client-id"  | gcloud secrets create COPPER_GOOGLE_CLIENT_ID   --data-file=-
echo -n "your-google-secret"     | gcloud secrets create COPPER_GOOGLE_CLIENT_SECRET --data-file=-
openssl rand -base64 32          | gcloud secrets create COPPER_JWT_SECRET         --data-file=-
```

### 3. Deploy to Cloud Run

Deploy directly from the local source. Cloud Run will automatically build the container image in the cloud using Cloud Build and deploy it:

```bash
SERVICE=copper-mcp
REGION=europe-west8
PROJECT_NUMBER=$(gcloud projects describe $(gcloud config get-value project) --format="value(projectNumber)")
SERVER_URL=https://${SERVICE}-${PROJECT_NUMBER}.${REGION}.run.app
PROJECT_ID=$(gcloud projects describe $(gcloud config get-value project) --format="value(projectId)")
ALLOWED_DOMAIN=your-workspace-domain.com   # Google Workspace domains allowed to sign in, comma-separated

gcloud run deploy ${SERVICE} \
  --source . \
  --region=${REGION} \
  --project=${PROJECT_ID} \
  --platform=managed \
  --no-allow-unauthenticated \
  --port=8080 \
  --set-env-vars="^;^NODE_ENV=production;SERVER_URL=${SERVER_URL};COPPER_ALLOWED_DOMAIN=${ALLOWED_DOMAIN}" \
  --set-secrets=COPPER_API_KEY=COPPER_API_KEY:latest,COPPER_USER_EMAIL=COPPER_USER_EMAIL:latest,COPPER_GOOGLE_CLIENT_ID=COPPER_GOOGLE_CLIENT_ID:latest,COPPER_GOOGLE_CLIENT_SECRET=COPPER_GOOGLE_CLIENT_SECRET:latest,COPPER_JWT_SECRET=COPPER_JWT_SECRET:latest
```

### 4. Configure Claude Desktop

```json
{
  "mcpServers": {
    "copper-crm": {
      "type": "http",
      "url": "https://<SERVER_URL>/mcp"
    }
  }
}
```

On first connection Claude Desktop will open the browser for Google login.

Each new sign-in shows the Google consent screen. After an update that changes the OAuth flow, existing connections must sign in again (reconnect the connector).


## License

MIT
