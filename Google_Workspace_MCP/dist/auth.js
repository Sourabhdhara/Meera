// src/auth.ts
import { google } from 'googleapis';
import { JWT } from 'google-auth-library';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import * as http from 'http';
import { fileURLToPath } from 'url';
import * as crypto from 'crypto';
import { logger } from './logger.js';
// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRootDir = path.resolve(__dirname, '..');
/** Credentials file path (legacy dev workflow fallback). */
const CREDENTIALS_PATH = path.join(projectRootDir, 'credentials.json');
/**
 * Token storage directory following XDG Base Directory spec.
 * Uses $XDG_CONFIG_HOME if set, otherwise ~/.config.
 *
 * When GOOGLE_MCP_PROFILE is set, tokens are stored in a subdirectory
 * per profile, allowing multiple Google accounts (one per project).
 */
function getConfigDir() {
    const xdg = process.env.XDG_CONFIG_HOME;
    const base = xdg || path.join(os.homedir(), '.config');
    const baseDir = path.join(base, 'google-docs-mcp');
    const profile = process.env.GOOGLE_MCP_PROFILE;
    if (profile && !/^[\w-]+$/.test(profile)) {
        throw new Error('GOOGLE_MCP_PROFILE must contain only alphanumeric characters, hyphens, or underscores.');
    }
    return profile ? path.join(baseDir, profile) : baseDir;
}
function getTokenPath() {
    return path.join(getConfigDir(), 'token.json');
}
function getAccountsIndexPath() {
    return path.join(getConfigDir(), 'accounts.json');
}
function getAccountTokenPath(accountId) {
    return path.join(getConfigDir(), 'accounts', `${accountId}.json`);
}
async function readAccountsIndex() {
    const idxPath = getAccountsIndexPath();
    try {
        const raw = await fs.readFile(idxPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && parsed.accounts) {
            return parsed;
        }
    }
    catch { }
    // Auto-migrate legacy single token.json as 'default' if present
    const legacyPath = getTokenPath();
    try {
        await fs.access(legacyPath);
        const accountsDir = path.join(getConfigDir(), 'accounts');
        await fs.mkdir(accountsDir, { recursive: true, mode: 0o700 });
        const content = await fs.readFile(legacyPath, 'utf8');
        await fs.writeFile(getAccountTokenPath('default'), content, { mode: 0o600 });
        const migrated = { active: 'default', accounts: { default: { addedAt: new Date().toISOString() } } };
        await fs.writeFile(idxPath, JSON.stringify(migrated, null, 2), { mode: 0o600 });
        return migrated;
    }
    catch { }
    return { active: null, accounts: {} };
}
async function writeAccountsIndex(idx) {
    const configDir = getConfigDir();
    await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(getAccountsIndexPath(), JSON.stringify(idx, null, 2), { mode: 0o600 });
}
// ---------------------------------------------------------------------------
// Scopes
// ---------------------------------------------------------------------------
const SCOPES = [
    'https://www.googleapis.com/auth/documents',
    'https://www.googleapis.com/auth/drive',
    'https://www.googleapis.com/auth/spreadsheets',
    'https://www.googleapis.com/auth/script.external_request',
    'https://www.googleapis.com/auth/script.projects',
    'https://www.googleapis.com/auth/gmail.modify',
    'https://www.googleapis.com/auth/calendar.events',
];
const TOKEN_CREDENTIAL_FIELDS = ['access_token', 'refresh_token', 'scope', 'token_type'];
export function sanitizeStoredTokenCredentials(rawCredentials) {
    if (!rawCredentials || typeof rawCredentials !== 'object' || Array.isArray(rawCredentials)) {
        throw new Error('Invalid saved token format.');
    }
    const raw = rawCredentials;
    const credentials = {};
    for (const field of TOKEN_CREDENTIAL_FIELDS) {
        const value = raw[field];
        if (typeof value === 'string' && value.length > 0) {
            credentials[field] = value;
        }
    }
    if (typeof raw.expiry_date === 'number') {
        credentials.expiry_date = raw.expiry_date;
    }
    if (!credentials.refresh_token && !credentials.access_token) {
        throw new Error('Saved token does not contain OAuth token credentials.');
    }
    return credentials;
}
export function createStoredTokenPayload(credentials) {
    return sanitizeStoredTokenCredentials({
        refresh_token: credentials.refresh_token,
    });
}
// ---------------------------------------------------------------------------
// Client secrets resolution
// ---------------------------------------------------------------------------
/**
 * Resolves OAuth client ID and secret.
 *
 * Priority:
 *   1. GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET env vars (npx / production)
 *   2. credentials.json in the project root (local dev fallback)
 */
export function describeMissingCredentials(credentialsPath, envId, envSecret) {
    // A half-configured environment is the most confusing case: the user believes
    // they configured the server, so "no credentials found" reads as a bug.
    if (envId && !envSecret) {
        return ('GOOGLE_CLIENT_ID is set but GOOGLE_CLIENT_SECRET is not, so OAuth cannot start. ' +
            'Set GOOGLE_CLIENT_SECRET as well, or remove GOOGLE_CLIENT_ID and place a ' +
            `credentials.json file at ${credentialsPath} instead.`);
    }
    if (!envId && envSecret) {
        return ('GOOGLE_CLIENT_SECRET is set but GOOGLE_CLIENT_ID is not, so OAuth cannot start. ' +
            'Set GOOGLE_CLIENT_ID as well, or remove GOOGLE_CLIENT_SECRET and place a ' +
            `credentials.json file at ${credentialsPath} instead.`);
    }
    return ('No OAuth credentials found. Either set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, ' +
        `or download your OAuth client JSON from the Google Cloud Console and save it as ${credentialsPath}. ` +
        'Then run `npx @a-bonus/google-docs-mcp auth` to authorize.');
}
async function loadClientSecrets() {
    // 1. Environment variables
    const envId = process.env.GOOGLE_CLIENT_ID;
    const envSecret = process.env.GOOGLE_CLIENT_SECRET;
    if (envId && envSecret) {
        return { client_id: envId, client_secret: envSecret };
    }
    // 2. credentials.json fallback
    let content;
    try {
        content = await fs.readFile(CREDENTIALS_PATH, 'utf8');
    }
    catch (err) {
        if (err.code === 'ENOENT') {
            throw new Error(describeMissingCredentials(CREDENTIALS_PATH, envId, envSecret));
        }
        if (err.code === 'EACCES') {
            throw new Error(`credentials.json exists at ${CREDENTIALS_PATH} but is not readable (EACCES). ` +
                'Fix its permissions, or set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET instead.');
        }
        throw err;
    }
    let keys;
    try {
        keys = JSON.parse(content);
    }
    catch {
        throw new Error(`${CREDENTIALS_PATH} is not valid JSON. Re-download the OAuth client JSON from the ` +
            'Google Cloud Console (APIs & Services -> Credentials -> your OAuth client -> Download JSON) ' +
            'and save it unmodified.');
    }
    return extractClientSecrets(keys, CREDENTIALS_PATH);
}
/**
 * Validates the shape of a parsed credentials.json and returns the OAuth client
 * pair, or throws an error that says what is wrong with the file.
 *
 * Kept separate from the filesystem so every branch is testable, and because the
 * shape errors are what users actually hit: issue #57 reported the failure
 * surfacing as "Cannot destructure property 'client_secret' of
 * 'credentials.installed' as it is undefined", which names no file and suggests
 * no fix.
 */
export function extractClientSecrets(keys, credentialsPath) {
    const key = keys?.installed || keys?.web;
    if (!key) {
        // Usually a service-account key or an API key rather than an OAuth client.
        const shape = Object.keys(keys ?? {})
            .slice(0, 5)
            .join(', ') || 'no top-level keys';
        throw new Error(`${credentialsPath} has no "installed" or "web" section, so it is not an OAuth client ` +
            `file (found: ${shape}). Download an OAuth 2.0 Client ID of type "Desktop app" or ` +
            '"Web application" from the Google Cloud Console; a service-account key will not work.');
    }
    const missing = ['client_id', 'client_secret'].filter((field) => !key[field]);
    if (missing.length > 0) {
        throw new Error(`${credentialsPath} is missing ${missing.join(' and ')} inside its ` +
            `"${keys.installed ? 'installed' : 'web'}" section. Re-download the OAuth client JSON ` +
            'from the Google Cloud Console and save it unmodified.');
    }
    return { client_id: key.client_id, client_secret: key.client_secret };
}
// ---------------------------------------------------------------------------
// Service account auth (unchanged)
// ---------------------------------------------------------------------------
async function authorizeWithServiceAccount() {
    const serviceAccountPath = process.env.SERVICE_ACCOUNT_PATH;
    const impersonateUser = process.env.GOOGLE_IMPERSONATE_USER;
    try {
        const keyFileContent = await fs.readFile(serviceAccountPath, 'utf8');
        const serviceAccountKey = JSON.parse(keyFileContent);
        const auth = new JWT({
            email: serviceAccountKey.client_email,
            key: serviceAccountKey.private_key,
            scopes: SCOPES,
            subject: impersonateUser,
        });
        await auth.authorize();
        if (impersonateUser) {
            logger.info(`Service Account authentication successful, impersonating: ${impersonateUser}`);
        }
        else {
            logger.info('Service Account authentication successful!');
        }
        return auth;
    }
    catch (error) {
        if (error.code === 'ENOENT') {
            logger.error(`FATAL: Service account key file not found at path: ${serviceAccountPath}`);
            throw new Error('Service account key file not found. Please check the path in SERVICE_ACCOUNT_PATH.');
        }
        logger.error('FATAL: Error loading or authorizing the service account key:', error.message);
        throw new Error('Failed to authorize using the service account. Ensure the key file is valid and the path is correct.');
    }
}
// ---------------------------------------------------------------------------
// Token persistence (XDG path)
// ---------------------------------------------------------------------------
async function loadSavedCredentialsIfExist() {
    try {
        const idx = await readAccountsIndex();
        const activeId = idx.active;
        const tokenPath = activeId ? getAccountTokenPath(activeId) : getTokenPath();
        const content = await fs.readFile(tokenPath, 'utf8');
        const credentials = sanitizeStoredTokenCredentials(JSON.parse(content));
        const { client_secret, client_id } = await loadClientSecrets();
        const client = new google.auth.OAuth2(client_id, client_secret);
        client.setCredentials(credentials);
        return client;
    }
    catch {
        return null;
    }
}
async function saveCredentials(client, accountId = null) {
    const configDir = getConfigDir();
    await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
    const idx = await readAccountsIndex();
    const targetId = accountId || idx.active || 'default';
    const accountsDir = path.join(configDir, 'accounts');
    await fs.mkdir(accountsDir, { recursive: true, mode: 0o700 });
    const tokenPath = getAccountTokenPath(targetId);
    const payload = JSON.stringify(createStoredTokenPayload(client.credentials), null, 2);
    await fs.writeFile(tokenPath, payload, { mode: 0o600 });
    // Also keep legacy token.json synced for the active account
    await fs.writeFile(getTokenPath(), payload, { mode: 0o600 });
    idx.accounts[targetId] = { ...(idx.accounts[targetId] || {}), addedAt: idx.accounts[targetId]?.addedAt || new Date().toISOString() };
    idx.active = targetId;
    await writeAccountsIndex(idx);
    logger.info('Token stored to', tokenPath);
}
// ---------------------------------------------------------------------------
// Interactive OAuth browser flow
// ---------------------------------------------------------------------------
let inFlightAuthPromise = null;
async function authenticate(accountId = null) {
    if (inFlightAuthPromise) {
        return inFlightAuthPromise;
    }
    inFlightAuthPromise = (async () => {
        const { client_secret, client_id } = await loadClientSecrets();
        // Start a temporary dual-stack local server (accepts both 127.0.0.1 and ::1 on localhost)
        const server = http.createServer();
        await new Promise((resolve) => server.listen(0, resolve));
        const port = server.address().port;
        const redirectUri = `http://localhost:${port}`;
        const oAuth2Client = new google.auth.OAuth2(client_id, client_secret, redirectUri);
        const state = crypto.randomBytes(32).toString('hex');
        // prompt: 'consent' is what makes re-authorization actually work. Google returns a refresh
        // token only when it re-asks for consent; for an app the user already granted, an offline
        // request without it yields an access token and no refresh token. Since only the refresh
        // token is persisted, a re-auth would then save nothing and leave the old grant — and its
        // old, narrower scope set — in place, while still reporting success. Adding a scope to
        // SCOPES would appear to do nothing at all.
        const authorizeUrl = oAuth2Client.generateAuthUrl({
            access_type: 'offline',
            prompt: 'consent',
            scope: SCOPES.join(' '),
            state,
        });
        logger.info('Authorize this app by visiting this url:', authorizeUrl);
        const AUTH_TIMEOUT_MS = 15 * 60 * 1000;
        let settled = false;
        let timeout;
        const code = await new Promise((resolve, reject) => {
            const finishReject = (err) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                try { server.close(); } catch { }
                reject(err);
            };
            timeout = setTimeout(() => {
                logger.error(`OAuth callback timed out on port ${port} before authorization completed.`);
                finishReject(new Error('OAuth callback timed out before authorization completed.'));
            }, AUTH_TIMEOUT_MS);
            server.on('close', () => {
                if (!settled) {
                    finishReject(new Error('OAuth callback server closed before authorization completed.'));
                }
            });
            server.on('request', (req, res) => {
                if (req.url === '/favicon.ico') {
                    res.writeHead(204);
                    res.end();
                    return;
                }
                const url = new URL(req.url || '/', `http://localhost:${port}`);
                const authCode = url.searchParams.get('code');
                const error = url.searchParams.get('error');
                if (error) {
                    res.writeHead(200, { 'Content-Type': 'text/html' });
                    res.end('<h1>Authorization failed</h1><p>You can close this tab.</p>');
                    finishReject(new Error(`Authorization error: ${error}`));
                    return;
                }
                const returnedState = url.searchParams.get('state');
                if (returnedState !== state) {
                    res.writeHead(400, { 'Content-Type': 'text/html' });
                    res.end('<h1>Invalid state parameter</h1><p>Possible CSRF attack. Please try again.</p>');
                    return;
                }
                if (authCode) {
                    res.writeHead(200, { 'Content-Type': 'text/html' });
                    res.end('<h1>Authorization successful!</h1><p>You can close this tab and return to MEERA.</p>');
                    if (!settled) {
                        settled = true;
                        clearTimeout(timeout);
                        try { server.close(); } catch { }
                        resolve(authCode);
                    }
                    return;
                }
                res.writeHead(204);
                res.end();
            });
        });
        const { tokens } = await oAuth2Client.getToken(code);
        oAuth2Client.setCredentials(tokens);
        if (!tokens.refresh_token) {
            throw new Error('Google returned no refresh token, so nothing was saved and the previous authorization ' +
                '(with whatever scopes it had) is still in force. Revoke this app at ' +
                'https://myaccount.google.com/permissions and run the auth flow again.');
        }
        await saveCredentials(oAuth2Client, accountId);
        logger.info(`Authentication successful! Granted scopes: ${tokens.scope ?? '(not reported)'}`);
        return oAuth2Client;
    })();
    try {
        return await inFlightAuthPromise;
    } finally {
        inFlightAuthPromise = null;
    }
}
// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
/**
 * Main authorization entry point used by the server at startup.
 *
 * Resolution order:
 *   1. SERVICE_ACCOUNT_PATH env var -> service account JWT
 *   2. Saved token in ~/.config/google-docs-mcp/token.json -> OAuth2Client
 *   3. Interactive browser OAuth flow -> OAuth2Client (saves token for next time)
 */
export async function authorize() {
    if (process.env.SERVICE_ACCOUNT_PATH) {
        logger.info('Service account path detected. Attempting service account authentication...');
        return authorizeWithServiceAccount();
    }
    logger.info('Attempting OAuth 2.0 authentication...');
    const client = await loadSavedCredentialsIfExist();
    if (client) {
        logger.info('Using saved credentials.');
        return client;
    }
    logger.info('No saved token found. Starting interactive authentication flow...');
    return authenticate();
}
/**
 * Forces the interactive OAuth browser flow, ignoring any saved token.
 * Used by the `auth` CLI subcommand to let users (re-)authorize.
 */
export async function runAuthFlow() {
    await authenticate();
}
export async function listAccounts() {
    return await readAccountsIndex();
}
export async function switchAccount(accountId) {
    const clean = String(accountId || '').trim();
    if (!clean || !/^[\w.-]{1,64}$/.test(clean)) {
        throw new Error('Invalid account_id. Use letters, numbers, hyphens, underscores, or dots.');
    }
    const idx = await readAccountsIndex();
    if (!idx.accounts[clean]) {
        throw new Error(`Account '${clean}' not found. Available: ${Object.keys(idx.accounts).join(', ') || 'none'}`);
    }
    const tokenPath = getAccountTokenPath(clean);
    const payload = await fs.readFile(tokenPath, 'utf8');
    await fs.writeFile(getTokenPath(), payload, { mode: 0o600 });
    idx.active = clean;
    await writeAccountsIndex(idx);
    return idx;
}
export async function addAccount(accountId) {
    const clean = String(accountId || '').trim();
    if (!clean || !/^[\w.-]{1,64}$/.test(clean)) {
        throw new Error('Invalid account_id. Use letters, numbers, hyphens, underscores, or dots (e.g. "work" or "personal").');
    }
    await authenticate(clean);
    return await readAccountsIndex();
}
export async function removeAccount(accountId) {
    const clean = String(accountId || '').trim();
    const idx = await readAccountsIndex();
    if (!idx.accounts[clean]) {
        throw new Error(`Account '${clean}' not found.`);
    }
    const keys = Object.keys(idx.accounts);
    if (keys.length <= 1) {
        throw new Error('Cannot remove the last authenticated account. Add another account first.');
    }
    delete idx.accounts[clean];
    try { await fs.unlink(getAccountTokenPath(clean)); } catch { }
    if (idx.active === clean) {
        const nextId = Object.keys(idx.accounts)[0];
        idx.active = nextId;
        const nextPayload = await fs.readFile(getAccountTokenPath(nextId), 'utf8');
        await fs.writeFile(getTokenPath(), nextPayload, { mode: 0o600 });
    }
    await writeAccountsIndex(idx);
    return idx;
}
