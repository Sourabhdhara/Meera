import { Type } from "@google/genai";

export const CORE_MCP_LIVE_TOOLS = new Set<string>([
  "mcp_open_config",
  "telegram_get_updates",
  "telegram_send_message",
  "mcp_telegram_get_me",
  "mcp_telegram_send_message",
  "mcp_telegram_send_photo",
  "mcp_telegram_get_chat",
  "mcp_google_docs_readDocument",
  "mcp_google_docs_createDocument",
  "mcp_google_docs_appendText",
  "mcp_google_docs_insertText",
  "mcp_google_docs_findAndReplace",
  "mcp_google_docs_insertImage",
  "mcp_google_docs_listDocuments",
  "mcp_google_docs_searchDocuments",
  "mcp_google_docs_listDriveFiles",
  "mcp_google_docs_searchDriveFiles",
  "mcp_google_docs_downloadFile",
  "mcp_google_docs_uploadFile",
  "mcp_google_docs_createFolder",
  "mcp_google_docs_deleteFile",
  "mcp_google_docs_readSpreadsheet",
  "mcp_google_docs_writeSpreadsheet",
  "mcp_google_docs_appendRows",
  "mcp_google_docs_listMessages",
  "mcp_google_docs_getMessage",
  "mcp_google_docs_sendEmail",
  "mcp_google_docs_listEvents",
  "mcp_google_docs_createEvent",
  "mcp_google_docs_listCalendars",
  "mcp_google_docs_getFreeBusy",
  "mcp_google_docs_respondToEvent",
  "mcp_google_docs_account_list",
  "mcp_google_docs_account_add",
  "mcp_google_docs_account_switch",
  "mcp_google_docs_account_remove",
  "mcp_github_search_repositories",
  "mcp_github_get_file_contents",
  "mcp_github_create_or_update_file",
  "mcp_github_push_files",
  "mcp_github_list_commits",
  "mcp_github_list_issues",
  "mcp_github_create_issue",
  "mcp_github_search_code",
  "mcp_github_list_pull_requests",
  "mcp_github_get_pull_request"
]);

export const BUILTIN_PARTITIONED_SERVERS = new Set(["google-docs", "github", "telegram", "whatsapp", "youtube"]);

export const truncateSchemaText = (text: string, maxLen: number): string => {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, Math.max(1, maxLen - 1)).trimEnd() + "…";
};

const ALLOWED_GEMINI_SCHEMA_KEYS = new Set([
  "type",
  "description",
  "properties",
  "required",
  "items",
  "enum",
  "anyOf",
  "nullable",
  "format",
  "minimum",
  "maximum",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern"
]);

const resolveLocalJsonPointer = (rootSchema: any, refPath: string): any => {
  if (!rootSchema || typeof refPath !== "string" || !refPath.startsWith("#/")) return null;
  const segments = refPath
    .slice(2)
    .split("/")
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cur: any = rootSchema;
  for (const seg of segments) {
    if (!cur || typeof cur !== "object") return null;
    cur = cur[seg];
  }
  return cur && typeof cur === "object" ? cur : null;
};

export const compactJsonSchemaNode = (
  node: any,
  maxPropDescLen = 80,
  rootSchema: any = node,
  visitedRefs: Set<string> = new Set()
): any => {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) {
    return node.map((item) => compactJsonSchemaNode(item, maxPropDescLen, rootSchema, visitedRefs));
  }

  let effectiveNode = node;
  if (typeof node.$ref === "string") {
    const refStr = node.$ref;
    if (visitedRefs.has(refStr)) {
      return {
        type: Type.OBJECT,
        ...(typeof node.description === "string" ? { description: truncateSchemaText(node.description, maxPropDescLen) } : {})
      };
    }
    const resolved = resolveLocalJsonPointer(rootSchema, refStr);
    if (resolved) {
      const nextVisited = new Set(visitedRefs);
      nextVisited.add(refStr);
      const { $ref: _dropRef, ...siblingOverrides } = node;
      return compactJsonSchemaNode(
        { ...resolved, ...siblingOverrides },
        maxPropDescLen,
        rootSchema,
        nextVisited
      );
    }
    const { $ref: _dropUnresolved, ...rest } = node;
    effectiveNode = Object.keys(rest).length > 0 ? { type: Type.OBJECT, ...rest } : { type: Type.OBJECT };
  }

  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(effectiveNode)) {
    if (k === "oneOf") {
      out.anyOf = compactJsonSchemaNode(v, maxPropDescLen, rootSchema, visitedRefs);
      continue;
    }
    if (!ALLOWED_GEMINI_SCHEMA_KEYS.has(k)) continue;
    if (k === "description" && typeof v === "string") {
      out.description = truncateSchemaText(v, maxPropDescLen);
    } else if (k === "type" && Array.isArray(v)) {
      const nonNull = v.filter((t) => t !== "null");
      if (nonNull.length > 0) out.type = nonNull[0];
      if (v.includes("null")) out.nullable = true;
    } else if (k === "properties" && v && typeof v === "object") {
      const compactProps: Record<string, any> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, any>)) {
        compactProps[pk] = compactJsonSchemaNode(pv, maxPropDescLen, rootSchema, visitedRefs);
      }
      out.properties = compactProps;
    } else if (k === "items" || k === "anyOf") {
      out[k] = compactJsonSchemaNode(v, maxPropDescLen, rootSchema, visitedRefs);
    } else {
      out[k] = v;
    }
  }
  return out;
};

export const isCoreLiveMcpTool = (tool: any): boolean => {
  const name = String(tool?.name || "");
  if (CORE_MCP_LIVE_TOOLS.has(name)) return true;
  if (name.startsWith("mcp_whatsapp_") || name.startsWith("mcp_youtube_")) return true;
  const srv = String(tool?._mcpServer || "");
  return Boolean(srv && !BUILTIN_PARTITIONED_SERVERS.has(srv));
};

export const parseGoAwayTimeLeftMs = (timeLeft: unknown): number => {
  if (typeof timeLeft === "number" && Number.isFinite(timeLeft)) return Math.max(5000, timeLeft);
  const str = String(timeLeft || "").trim();
  const match = str.match(/(\d+(?:\.\d+)?)\s*s/i);
  if (match) return Math.max(5000, Math.round(Number(match[1]) * 1000));
  return 45000;
};
