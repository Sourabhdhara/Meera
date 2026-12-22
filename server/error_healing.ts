/**
 * Dynamic runtime error classifier & self-healing advisor for MCP tools.
 * Inspects any tool error output, classifies the root cause, attaches the tool's
 * live inputSchema on argument/validation errors, and gives concrete next steps
 * so Meera can self-correct instead of repeating failing calls or guessing.
 */

export interface McpDiagnosis {
  category:
    | "auth_required"
    | "schema_or_args"
    | "not_found"
    | "transport_or_timeout"
    | "rate_limit"
    | "runtime_error";
  explanation: string;
  next_steps: string[];
  expected_schema?: any;
  server_status?: { running: boolean; starting?: boolean };
}

function flattenErrorText(output: any): string {
  if (!output) return "";
  if (typeof output === "string") return output;
  const parts: string[] = [];
  if (typeof output.error === "string") parts.push(output.error);
  if (typeof output.message === "string") parts.push(output.message);
  if (Array.isArray(output.content)) {
    for (const c of output.content) {
      if (typeof c?.text === "string") parts.push(c.text);
    }
  }
  return parts.join(" ").trim() || JSON.stringify(output);
}

export function isToolErrorOutput(output: any): boolean {
  if (!output || typeof output !== "object") return false;
  if (output.isError === true) return true;
  if (typeof output.error === "string" && output.error.trim().length > 0) return true;
  if (output.ok === false) return true;
  return false;
}

export function enrichMcpErrorOutput(
  toolName: string,
  output: any,
  toolSchema?: any,
  serverStatus?: { running: boolean; starting?: boolean }
): any {
  if (!isToolErrorOutput(output)) return output;
  const text = flattenErrorText(output);
  if (!text) return output;

  let diagnosis: McpDiagnosis;

  if (/(?:auth(?:entication|orize|orization)?\s+required|awaiting_authentication|invalid_grant|token\s+expired|access_denied|unauthorized|401\b|auth_url)/i.test(text)) {
    const isDenied403 = /403|access_denied/i.test(text);
    const isInvalidGrant = /invalid_grant|token\s+expired/i.test(text);
    const hasExplicitUrl = /https?:\/\/[^\s"'<>()]+/i.test(text);
    diagnosis = {
      category: "auth_required",
      explanation: isDenied403
        ? "OAuth login was blocked (403 access_denied), usually because the Google account is not listed under Test Users in Google Cloud Console."
        : isInvalidGrant
          ? "The saved OAuth token has expired or been revoked (invalid_grant). MEERA is attempting to archive the expired token and restart the MCP server to start a fresh localhost OAuth login."
          : hasExplicitUrl
            ? "This MCP server emitted a real OAuth URL that MEERA opened in the user's browser."
            : "This MCP server requires OAuth re-authentication, and NO OAuth URL was returned in this error output.",
      next_steps: isDenied403
        ? [
            "Inform the user to add that Gmail address under Google Auth Platform -> Audience -> Test Users.",
            "Do NOT fabricate manual OAuth URLs via open_web_url."
          ]
        : isInvalidGrant
          ? [
              "Tell the user honestly that the saved Google OAuth token expired (invalid_grant) — do NOT claim a link is already open unless the user confirms seeing Chrome.",
              "Tell the user MEERA is restarting google-docs for fresh OAuth login (or they can click Restart on google-docs in Menu -> MCP).",
              "Wait for the user to finish Google sign-in before retrying."
            ]
          : hasExplicitUrl
            ? [
                "Ask the user to approve access in the browser tab that just opened, then retry the tool once.",
                "Do NOT construct or guess OAuth URLs yourself with open_web_url."
              ]
            : [
                "Be honest: NO browser link was returned or opened automatically for this error.",
                "Tell the user to restart/re-link this MCP server from Menu -> MCP so a fresh OAuth browser tab opens.",
                "Do NOT construct or guess OAuth URLs yourself with open_web_url."
              ]
    };
  } else if (/(?:invalid_type|invalid\s+param|invalid_argument|validation|zoderror|unknown\s+node|missing\s+required|required\s+parameter|expected\s+\w+|bad\s+request|400\b)/i.test(text)) {
    diagnosis = {
      category: "schema_or_args",
      explanation: `The arguments passed to '${toolName}' did not match the tool's expected schema or query syntax.`,
      next_steps: [
        "Inspect 'expected_schema' attached in this diagnosis.",
        "Fix the parameter names, nesting, or types and retry the tool once."
      ],
      ...(toolSchema ? { expected_schema: toolSchema } : {})
    };
  } else if (/(?:not\s+found|enoent|no\s+such\s+file|does\s+not\s+exist|unknown\s+account|404\b)/i.test(text)) {
    diagnosis = {
      category: "not_found",
      explanation: `Target resource, file, or account could not be found by '${toolName}'.`,
      next_steps: [
        "Call a discovery/list/search tool first (e.g. account_list, files_search, or search_files for local paths) to get the exact ID, email, or path.",
        "Do NOT repeat the exact same failing call without verifying the target."
      ]
    };
  } else if (/(?:timed?\s*out|not\s+connected|epipe|broken\s+pipe|exited|econnrefused|spawn)/i.test(text)) {
    diagnosis = {
      category: "transport_or_timeout",
      explanation: `The MCP tool '${toolName}' timed out or lost transport connection.`,
      next_steps: [
        "Check 'server_status' below; crashed stdio servers are auto-restarted on the next call.",
        "If the server is waiting on browser authentication, ask the user to check Chrome.",
        "Use 'inspect_runtime_logs' if repeated timeouts persist."
      ],
      ...(serverStatus ? { server_status: serverStatus } : {})
    };
  } else if (/(?:429|resource_exhausted|quota|rate\s*limit)/i.test(text)) {
    diagnosis = {
      category: "rate_limit",
      explanation: "Upstream API rate limit or quota was exceeded.",
      next_steps: [
        "Do NOT retry immediately in a loop.",
        "Explain the quota/rate limit clearly to the user."
      ]
    };
  } else {
    diagnosis = {
      category: "runtime_error",
      explanation: `Tool '${toolName}' returned a runtime error.`,
      next_steps: [
        "Read the error text carefully and adapt parameters or use an alternative tool.",
        "Call 'inspect_runtime_logs' if you need recent errors.log / commands.log context to explain or fix the issue."
      ]
    };
  }

  return {
    ...(typeof output === "object" ? output : { result: output }),
    _meera_diagnosis: diagnosis
  };
}
