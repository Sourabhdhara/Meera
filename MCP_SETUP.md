# MEERA MCP Setup Guide

Configuration file (per-user runtime vault):

```text
%APPDATA%\MEERA\mcp\config\mcp-servers.json
```

MEERA reads MCP servers from the `servers` array. Each server uses:

- `id`: unique identifier
- `name`: name shown in the MCP Hub
- `enabled`: `true` starts it automatically; `false` disables/stops it
- `transport`: normally `stdio` for local `npx`/Node servers
- `command` and `args`: process to start
- `environment`: credentials and runtime settings
- `features`: descriptive UI metadata

After changing the configuration, restart MEERA or refresh the MCP Hub. Gemini receives newly discovered tools when its Live session reconnects.

## 1. WhatsApp

WhatsApp uses a local WhatsApp Web session and QR linking.

```json
{
  "id": "whatsapp",
  "name": "WhatsApp",
  "enabled": true,
  "transport": "stdio",
  "command": "node",
  "args": ["WhatsApp_MCP_New/server.mjs"],
  "workingDirectory": ".",
  "features": ["status", "messages", "contacts", "groups", "files", "locations"]
}
```

Setup:

1. Set `enabled` to `true`.
2. Press Start in the MCP Hub.
3. Scan the QR code with WhatsApp.
4. Wait for `READY`.
5. Use Delink only from the manual UI when changing the WhatsApp account.

Gemini can use WhatsApp functional tools, but Start, Stop, Restart, and Delink are manual-only controls.

## 2. GitHub

```json
{
  "id": "github",
  "name": "GitHub",
  "enabled": true,
  "transport": "stdio",
  "command": "npx",
  "args": ["-y", "@modelcontextprotocol/server-github"],
  "environment": {
    "GITHUB_PERSONAL_ACCESS_TOKEN": "YOUR_NEW_GITHUB_TOKEN"
  },
  "features": ["repositories", "issues", "commits", "pull_requests"]
}
```

Create a least-privilege GitHub token and never commit it to source control.

## 3. YouTube

```json
{
  "id": "youtube",
  "name": "YouTube",
  "enabled": true,
  "transport": "stdio",
  "command": "npx",
  "args": ["-y", "@kirbah/mcp-youtube"],
  "environment": {
    "YOUTUBE_API_KEY": "YOUR_NEW_YOUTUBE_API_KEY"
  },
  "features": ["video_search", "transcripts", "channel_metadata"]
}
```

Enable YouTube Data API in Google Cloud and create an API key.

## 4. Telegram

```json
{
  "id": "telegram",
  "name": "Telegram",
  "enabled": true,
  "transport": "stdio",
  "command": "npx",
  "args": ["-y", "telegram-bot-mcp-server"],
  "environment": {
    "TELEGRAM_BOT_API_TOKEN": "YOUR_NEW_TELEGRAM_BOT_TOKEN"
  },
  "features": ["messages", "channels", "notifications"]
}
```

Setup:

1. Open `@BotFather` in Telegram.
2. Send `/newbot` and create the bot.
3. Put the new token in `TELEGRAM_BOT_API_TOKEN`.
4. Open the new bot and send `/start`.
5. Ask Meera to fetch Telegram updates and return the numeric `chat_id`.
6. Send messages using that `chat_id`, not a phone number.

A Telegram bot cannot start a private conversation with a person who has never messaged the bot.

## Google Cloud Setup (One-Time Guide for YouTube, Gmail, Drive, Sheets & Calendar)

All Google MCP servers share **one** Google Cloud project and **one** OAuth Client ID (no billing card is required for Gmail, Drive, Sheets, Calendar, or YouTube Data API).

1. **Create / Select Project:**
   - Open [Google Cloud Console](https://console.cloud.google.com) and sign in.
   - Click the top **Project dropdown** -> **New Project** (e.g., `MEERA MCP`) -> **Create**, then select it.
2. **Enable APIs:**
   - Go to **APIs & Services** -> **Library** and enable each service you plan to use:
     - **YouTube Data API v3** (for YouTube MCP)
     - **Gmail API** (for Gmail MCP)
     - **Google Drive API** (for Drive MCP)
     - **Google Sheets API** (for Sheets MCP)
     - **Google Calendar API** (for Calendar MCP)
3. **Configure OAuth Consent Screen & Audience (`Google Auth platform`):**
   - Go to **Google Auth platform** (or **APIs & Services** -> **OAuth consent screen**).
   - Fill **App Information** (app name e.g. `MEERA MCP`, your support email).
   - Under **Audience**, select **External** (for personal `@gmail.com` accounts; *Internal* only works for paid Google Workspace organizations) -> **Next** -> **Create**.
   - *(Note: Once created, you will see **Overview**, **Branding**, **Audience**, **Clients**, **Data Access** in the left menu.)*
4. **Add Test Users (Crucial to avoid `Error 403: access_denied`):**
   - Go to **Google Auth platform** -> **Audience** -> **Test users** -> **+ Add users**, add **every `@gmail.com` address** you will sign in with (e.g., primary and secondary accounts) and click **Save**.
   - While the app is in **Testing** mode, any unlisted Google account will be blocked with `Error 403: access_denied`.
5. **Create Credentials (`Clients` & `API key`):**
   - **For Gmail, Drive, Sheets, Calendar (OAuth Client):**
     - Go to **Google Auth platform** -> **Clients** -> **+ Create client** (or **APIs & Services** -> **Credentials** -> **+ Create Credentials** -> **OAuth client ID**).
     - Choose **Application type: Desktop app**, give it a name (e.g. `MEERA Desktop`), leave **"Use this client for an AI-powered agent"** unchecked, and click **Create**.
     - Copy the **Client ID** (`GOOGLE_CLIENT_ID`) and **Client secret** (`GOOGLE_CLIENT_SECRET`).
   - **For YouTube (API Key):**
     - Go to **APIs & Services** -> **Credentials** -> **+ Create Credentials** -> **API key** (`AIza...`) and restrict it to **YouTube Data API v3**.

> **Centralized Token Vault:** MEERA automatically isolates OAuth tokens per credential inside `%APPDATA%\MEERA\mcp\tokens`, so switching or updating keys never corrupts other accounts.

## 5. Gmail

```json
{
  "id": "gmail",
  "name": "Gmail",
  "enabled": true,
  "transport": "stdio",
  "command": "node",
  "args": ["node_modules/@mcp-z/mcp-gmail/bin/server.js"],
  "workingDirectory": ".",
  "environment": {
    "GOOGLE_CLIENT_ID": "YOUR_GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET": "YOUR_GOOGLE_CLIENT_SECRET"
  },
  "features": ["email_search", "unread_messages", "drafting"]
}
```

Setup:

1. Enable **Gmail API** and complete the Google Cloud OAuth + Test User setup above.
2. Uses the locally pinned `@mcp-z/mcp-gmail` package (patched via `postinstall` for file `attachments` and `isRead` search).
3. Authorize once in the browser when prompted; MEERA automatically opens the OAuth URL and stores tokens in `%APPDATA%\MEERA\mcp\tokens`.

## 6. Google Drive

```json
{
  "id": "google-drive",
  "name": "Google Drive",
  "enabled": true,
  "transport": "stdio",
  "command": "npx",
  "args": ["-y", "@mcp-z/mcp-drive"],
  "environment": {
    "GOOGLE_CLIENT_ID": "YOUR_GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET": "YOUR_GOOGLE_CLIENT_SECRET"
  },
  "features": ["file_search", "file_read", "file_list", "upload", "download", "folders"]
}
```

Setup:

1. Enable **Google Drive API** in the same Google Cloud project.
2. Reuse the same Desktop `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
3. Restart MEERA and approve Drive OAuth once in the browser.

Google Search does not require a Google MCP; MEERA already has native search tools. Google Drive MCP is only for Drive files and folders.

## 7. Google Sheets

```json
{
  "id": "google-sheets",
  "name": "Google Sheets",
  "enabled": true,
  "transport": "stdio",
  "command": "npx",
  "args": ["-y", "@mcp-z/mcp-sheets"],
  "environment": {
    "GOOGLE_CLIENT_ID": "YOUR_GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET": "YOUR_GOOGLE_CLIENT_SECRET"
  },
  "features": ["spreadsheets", "read_cells", "write_cells", "formulas"]
}
```

Setup:

1. Enable **Google Sheets API** in the same Google Cloud project.
2. Reuse the same `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
3. Restart MEERA and approve Sheets OAuth once in the browser.

## 8. Google Calendar

`@cocal/google-calendar-mcp` reads a standard Google OAuth JSON file (`GOOGLE_OAUTH_CREDENTIALS`) instead of raw `GOOGLE_CLIENT_ID` env vars.

1. Create `%APPDATA%\MEERA\mcp\config\gcp-oauth.keys.json` using your same Desktop OAuth client:

```json
{
  "installed": {
    "client_id": "YOUR_GOOGLE_CLIENT_ID",
    "project_id": "meera-mcp",
    "auth_uri": "https://accounts.google.com/o/oauth2/auth",
    "token_uri": "https://oauth2.googleapis.com/token",
    "auth_provider_x509_cert_url": "https://www.googleapis.com/oauth2/v1/certs",
    "client_secret": "YOUR_GOOGLE_CLIENT_SECRET",
    "redirect_uris": ["http://localhost"]
  }
}
```

2. Add the server entry to `mcp-servers.json`:

```json
{
  "id": "google-calendar",
  "name": "Google Calendar",
  "enabled": true,
  "transport": "stdio",
  "command": "npx",
  "args": ["-y", "@cocal/google-calendar-mcp"],
  "environment": {
    "GOOGLE_OAUTH_CREDENTIALS": "C:\\Users\\YOUR_USER\\AppData\\Roaming\\MEERA\\mcp\\config\\gcp-oauth.keys.json"
  },
  "features": ["events", "create_event", "update_event", "calendars"]
}
```

3. Enable **Google Calendar API** in Google Cloud Console and restart MEERA.
4. When prompted, run `manage_accounts` (`action: "add"`). Note: `@cocal/google-calendar-mcp` does not allow removing the **last** authenticated account — to switch accounts, add the new account first, then remove the old one.

## 9. Google Docs

```json
{
  "id": "google-docs",
  "name": "Google Docs",
  "enabled": true,
  "transport": "stdio",
  "command": "npx",
  "args": ["-y", "@a-bonus/google-docs-mcp"],
  "environment": {
    "GOOGLE_CLIENT_ID": "YOUR_GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET": "YOUR_GOOGLE_CLIENT_SECRET"
  },
  "features": ["documents", "read_doc", "edit_doc", "comments"]
}
```

Setup:

1. Enable **Google Docs API** in the same Google Cloud project (Drive API should also be enabled).
2. Reuse the same `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
3. Run one-time authorization (with those env vars set) so it saves `~/.config/google-docs-mcp/token.json`:
   `npx -y @a-bonus/google-docs-mcp auth`
4. Restart MEERA.

## Security

- Never paste real tokens into chat, source control, screenshots, or documentation.
- Rotate any credential that has already been exposed.
- Use least-privilege scopes and tokens.
- Keep `mcp-servers.json` local and private.
- Set `enabled: false` for a server you are not using.

## Troubleshooting

- `ECONNREFUSED 127.0.0.1:3000`: MEERA backend is still starting or has stopped; wait or restart MEERA.
- `spawn npx ENOENT`/`EINVAL`: restart MEERA after the Windows `npx.cmd` fix is loaded.
- Gmail repeatedly opens login: check Test User/OAuth consent and `%APPDATA%\MEERA\mcp\tokens`.
- `Error 403: access_denied` on Google login: your OAuth app is in **Testing** mode and that Gmail address is missing from **Audience -> Test users** in Google Cloud Console.
- `Error 400: Required parameter is missing: response_type`: open the full OAuth URL directly from MEERA's auto-opened browser tab (avoid manually copying truncated links).
- Telegram cannot send to a phone number: obtain the numeric `chat_id` after the user sends `/start`.
- WhatsApp QR/auth problems: use the manual Delink button, then Start and scan a fresh QR.
