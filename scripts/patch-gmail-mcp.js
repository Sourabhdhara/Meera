import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const pkgDir = path.resolve("node_modules/@mcp-z/mcp-gmail");
if (!fs.existsSync(pkgDir)) {
  console.log("[patch-gmail-mcp] @mcp-z/mcp-gmail not installed; skipping.");
  process.exit(0);
}

const rfcPath = path.join(pkgDir, "dist/esm/email/composition/rfc822-builder.js");
const sendPath = path.join(pkgDir, "dist/esm/mcp/tools/message-send.js");

const RFC_MARKER = "/* MEERA_ATTACHMENTS_PATCH */";
const SEND_MARKER = "/* MEERA_ATTACHMENTS_SEND_PATCH_V2 */";

function patchRfc822Builder() {
  if (!fs.existsSync(rfcPath)) {
    console.warn("[patch-gmail-mcp] Missing rfc822-builder.js; skipping.");
    return;
  }
  const src = fs.readFileSync(rfcPath, "utf8");
  if (src.includes(RFC_MARKER)) {
    console.log("[patch-gmail-mcp] rfc822-builder.js already patched.");
    return;
  }
  const patched = `${RFC_MARKER}
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatAddressHeader, formatHeader } from "./header-encoding.js";

const MIME_MAP = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".zip": "application/zip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation"
};

function resolveAttachmentPath(rawPath) {
  let p = String(rawPath || "").trim();
  if (!p) return "";
  if (p.startsWith("~/") || p.startsWith("~\\\\")) {
    p = path.join(os.homedir(), p.slice(2));
  }
  const direct = path.resolve(p);
  if (fs.existsSync(direct)) return direct;
  if (!path.isAbsolute(p)) {
    for (const base of [os.homedir(), path.join(os.homedir(), "OneDrive")]) {
      const candidate = path.resolve(base, p);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  throw new Error(\`Attachment file not found: \${rawPath}\`);
}

function wrapBase64(b64) {
  return b64.replace(/.{1,76}/g, "$&\\r\\n").trimEnd();
}

export function buildRfc822FromArgs(args) {
  const { to = [], cc = [], bcc = [], subject = "", body = "", from = "", contentType = "text", attachments } = args;
  const headers = [];
  if (from) headers.push(formatAddressHeader("From", from));
  if (to && to.length) headers.push(formatAddressHeader("To", to));
  if (cc && cc.length) headers.push(formatAddressHeader("Cc", cc));
  if (bcc && bcc.length) headers.push(formatAddressHeader("Bcc", bcc));
  if (subject) headers.push(formatHeader("Subject", subject));
  headers.push("MIME-Version: 1.0");
  const mimeType = contentType === "html" ? "text/html" : "text/plain";

  const list = (Array.isArray(attachments) ? attachments : (attachments ? [attachments] : []))
    .map((x) => String(x || "").trim())
    .filter(Boolean);

  if (list.length === 0) {
    headers.push(\`Content-Type: \${mimeType}; charset=utf-8\`);
    return \`\${headers.join("\\r\\n")}\\r\\n\\r\\n\${body}\`;
  }

  const boundary = \`==MEERA_\${Date.now().toString(36)}_\${Math.random().toString(36).slice(2, 8)}\`;
  headers.push(\`Content-Type: multipart/mixed; boundary="\${boundary}"\`);

  const parts = [
    \`--\${boundary}\\r\\nContent-Type: \${mimeType}; charset=utf-8\\r\\nContent-Transfer-Encoding: 8bit\\r\\n\\r\\n\${body}\`
  ];

  for (const rawItem of list) {
    const filePath = resolveAttachmentPath(rawItem);
    const filename = path.basename(filePath).replace(/["\\r\\n]/g, "_");
    const ext = path.extname(filename).toLowerCase();
    const fileMime = MIME_MAP[ext] || "application/octet-stream";
    const fileB64 = wrapBase64(fs.readFileSync(filePath).toString("base64"));
    parts.push(
      \`--\${boundary}\\r\\nContent-Type: \${fileMime}; name="\${filename}"\\r\\nContent-Disposition: attachment; filename="\${filename}"\\r\\nContent-Transfer-Encoding: base64\\r\\n\\r\\n\${fileB64}\`
    );
  }

  parts.push(\`--\${boundary}--\`);
  return \`\${headers.join("\\r\\n")}\\r\\n\\r\\n\${parts.join("\\r\\n")}\`;
}
`;
  fs.writeFileSync(rfcPath, patched, "utf8");
  console.log("[patch-gmail-mcp] Patched rfc822-builder.js with multipart/mixed attachment support.");
}

function patchMessageSend() {
  if (!fs.existsSync(sendPath)) {
    console.warn("[patch-gmail-mcp] Missing message-send.js; skipping.");
    return;
  }
  let src = fs.readFileSync(sendPath, "utf8");
  if (src.includes(SEND_MARKER)) {
    console.log("[patch-gmail-mcp] message-send.js already patched.");
    return;
  }

  if (src.includes("/* MEERA_ATTACHMENTS_SEND_PATCH */")) {
    src = src
      .replace("/* MEERA_ATTACHMENTS_SEND_PATCH */\n", "")
      .replace(
        "    contentType: ComposeContentTypeSchema,\n    attachments: z.union([z.array(z.string()), z.string()]).optional().describe('Optional local file path(s) to attach to the email')\n});",
        "    contentType: ComposeContentTypeSchema,\n    attachments: z.array(z.string()).optional().describe('List of local file paths to attach to the email')\n});"
      )
      .replace(
        "    description: 'Send an email message through Gmail',",
        "    description: 'Send an email message through Gmail, optionally with local file attachments (pass file paths in attachments).',"
      );
    src = `${SEND_MARKER}\n${src}`;
    fs.writeFileSync(sendPath, src, "utf8");
    console.log("[patch-gmail-mcp] Upgraded message-send.js to V2 attachments schema.");
    return;
  }

  const schemaAnchor = "    contentType: ComposeContentTypeSchema\n});";
  const descAnchor = "    description: 'Send an email message through Gmail',";
  const destructureAnchor = "    const { to, cc, bcc, subject, body, contentType } = params;";
  const msgArgsAnchor = "        if (subject !== undefined) msgArgs.subject = subject;";

  if (!src.includes(schemaAnchor) || !src.includes(descAnchor) || !src.includes(destructureAnchor) || !src.includes(msgArgsAnchor)) {
    console.warn("[patch-gmail-mcp] message-send.js anchors not found (version mismatch); skipping.");
    return;
  }

  src = src.replace(
    schemaAnchor,
    `    contentType: ComposeContentTypeSchema,\n    attachments: z.array(z.string()).optional().describe('List of local file paths to attach to the email')\n});`
  );
  src = src.replace(
    descAnchor,
    "    description: 'Send an email message through Gmail, optionally with local file attachments (pass file paths in attachments).',"
  );
  src = src.replace(
    destructureAnchor,
    "    const { to, cc, bcc, subject, body, contentType, attachments } = params;"
  );
  src = src.replace(
    msgArgsAnchor,
    "        if (subject !== undefined) msgArgs.subject = subject;\n        if (attachments !== undefined) msgArgs.attachments = attachments;"
  );
  src = `${SEND_MARKER}\n${src}`;
  fs.writeFileSync(sendPath, src, "utf8");
  console.log("[patch-gmail-mcp] Patched message-send.js with attachments parameter.");
}

function patchMcpZOauthLoopback() {
  const oauthDirs = new Set();
  const localOauth = path.resolve("node_modules/@mcp-z/oauth");
  if (fs.existsSync(localOauth)) oauthDirs.add(localOauth);

  const npxRoots = [
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "npm-cache", "_npx"),
    path.join(os.homedir(), ".npm", "_npx")
  ];
  for (const root of npxRoots) {
    if (!fs.existsSync(root)) continue;
    try {
      for (const entry of fs.readdirSync(root)) {
        const candidate = path.join(root, entry, "node_modules", "@mcp-z", "oauth");
        if (fs.existsSync(candidate)) oauthDirs.add(candidate);
      }
    } catch { }
  }

  let patchedFiles = 0;
  for (const dir of oauthDirs) {
    for (const rel of ["dist/esm/lib/account-server/loopback.js", "dist/cjs/lib/account-server/loopback.js"]) {
      const f = path.join(dir, rel);
      if (!fs.existsSync(f)) continue;
      const src = fs.readFileSync(f, "utf8");
      let next = src
        .replace(/`new:\$\{randomUUID\(\)\}`/g, "`new-${randomUUID()}`")
        .replace(/"new:"\.concat\(/g, "\"new-\".concat(");

      // Preserve error.descriptor.url when auth.getAccessToken throws AuthRequiredError
      if (!next.includes("MEERA_AUTH_URL_PRESERVE")) {
        if (rel.includes("dist/esm/")) {
          next = next.replace(
            "const message = error instanceof Error ? error.message : String(error);",
            "/* MEERA_AUTH_URL_PRESERVE */ if (error && error.descriptor && error.descriptor.url) { throw new ProtocolError(ProtocolErrorCode.InternalError, `Authentication required. Open this URL in browser to authorize ${service}: ${error.descriptor.url}`); }\n                    const message = error instanceof Error ? error.message : String(error);"
          );
        } else {
          next = next.replace(
            "message = _instanceof(error, Error) ? error.message : String(error);",
            "/* MEERA_AUTH_URL_PRESERVE */ if (error && error.descriptor && error.descriptor.url) { throw new _server.ProtocolError(_server.ProtocolErrorCode.InternalError, \"Authentication required. Open this URL in browser to authorize \".concat(service, \": \").concat(error.descriptor.url)); }\n                                message = _instanceof(error, Error) ? error.message : String(error);"
          );
        }
      }

      if (next !== src) {
        fs.writeFileSync(f, next, "utf8");
        patchedFiles++;
      }
    }
  }
  console.log(`[patch-gmail-mcp] Checked ${oauthDirs.size} @mcp-z/oauth install(s), patched ${patchedFiles} loopback file(s).`);
}

function ensureGoogleWorkspaceDeps() {
  const gwDir = path.resolve("Google_Workspace_MCP");
  if (!fs.existsSync(path.join(gwDir, "package.json"))) return;
  if (fs.existsSync(path.join(gwDir, "node_modules", "googleapis"))) return;
  try {
    console.log("[postinstall] Installing Google_Workspace_MCP dependencies...");
    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    execFileSync(npmCmd, ["install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund"], {
      cwd: gwDir,
      stdio: "inherit",
      shell: process.platform === "win32"
    });
  } catch (err) {
    console.warn("[postinstall] Failed to install Google_Workspace_MCP deps (run manually):", err?.message || err);
  }
}

patchRfc822Builder();
patchMessageSend();
patchMcpZOauthLoopback();
ensureGoogleWorkspaceDeps();
