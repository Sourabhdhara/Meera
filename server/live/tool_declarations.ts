import { Type, Behavior } from "@google/genai";
import { getTelegramExtraToolDeclarations } from "../telegram_tools";

export interface BuildLiveToolsParams {
  useNonBlockingToolBehavior: boolean;
  dynamicDesktopTools: any[];
  extendedMcpMetaTool: any | null;
  baseGeminiMcpTools: any[];
}

/**
 * Builds the complete Gemini Live `functionDeclarations` list for Meera (Brain 1).
 * Pure function — zero closure side effects or TDZ dependencies.
 */
export function buildLiveFunctionDeclarations(params: BuildLiveToolsParams): any[] {
  const {
    useNonBlockingToolBehavior,
    dynamicDesktopTools,
    extendedMcpMetaTool,
    baseGeminiMcpTools
  } = params;

  const rawList = [
    {
      name: "stay_silent",
      ...(useNonBlockingToolBehavior ? { behavior: Behavior.NON_BLOCKING } : {}),
      description: "Call silently as your ONLY action (ZERO spoken words before or after) whenever audio is fuzzy/garbled ASR, unaddressed 1-5 word room/family/household talk or someone else's name ('इशांक', 'चावल है', 'मम्मी...', 'सुना ही नहीं आपने'), TV/video chatter, or 'चुप हो जाओ'/'मेरे को कुछ मत बोलो, काम करने दो'. NEVER force memory links or ask 'ये किसका नाम है?' / 'फिर से बताओ?' — when unsure if it was meant for Meera, ALWAYS call stay_silent silently! NEVER call stay_silent when user directly says 'Meera' or continues active Study Board/Ben/WhatsApp work.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          reason: {
            type: Type.STRING,
            enum: ["talking_to_someone_else", "out_of_context", "user_asked_pause", "inaudible_or_garbled"],
            description: "Why Meera should remain silent for this turn."
          }
        },
        required: ["reason"]
      }
    },
    {
      name: "changeBackground",
      description: "Changes Meera character's aura color only. This does not change the settings or application window theme.",
      parameters: { type: Type.OBJECT, properties: { color: { type: Type.STRING, description: "violet, crimson, emerald, celestial, gold, rose, or charcoal" } }, required: ["color"] }
    },
    {
      name: "saveCustomMemory",
      description: "Allows Meera to save or update a piece of critical user information to her persistent memory core. Automatically merges and updates existing records on the same subject to prevent duplicates.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          category: {
            type: Type.STRING,
            description: "The memory category.",
            enum: ["identity", "preference", "goal", "project", "relationship", "emotional", "behavior", "practice"]
          },
          text: {
            type: Type.STRING,
            description: "Precise, complete third-person statement."
          }
        },
        required: ["category", "text"]
      }
    },
    {
      name: "recallMemory",
      description: "Searches Meera's persistent vector memories, past session summaries, AND exact verbatim conversation transcripts. ALWAYS call this whenever the user references earlier conversations, drafted messages, or asks what you talked about last time.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          query: {
            type: Type.STRING,
            description: "The topic, project name, or keyword to look up in persistent memory."
          }
        },
        required: ["query"]
      }
    },
    {
      name: "run_slot3_engineer",
      ...(useNonBlockingToolBehavior ? { behavior: Behavior.NON_BLOCKING } : {}),
      description: "[CAT:TEAM/BEN] Autonomous Engineer (Slot 3): STRICT RULE — NEVER call Ben and NEVER say 'main Ben ko bolti hoon' unless the user EXPLICITLY asks for Ben ('Ben ko bol do', 'Ben se karao', 'continuous loop'). Solve or report errors yourself; do NOT escalate to Ben on your own. DEFAULT CONTINUITY: unfinished paused_checkpoint jobs auto-resume unless fresh_start=true. ONLY set auto_apply_after_verify=true when the user explicitly pre-authorized.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          goal: { type: Type.STRING, description: "Clear task or project goal; when escalating after a failed attempt, ALWAYS include exact error, paths, and what Meera already tried." },
          mode: { type: Type.STRING, enum: ["deep", "fast"], description: "deep (default, complex coding/fixes) or fast (quick lookup/audit)." },
          target_dir: { type: Type.STRING, description: "Optional working directory path (e.g. '~/Desktop/MyApp' for a new project)." },
          continue_job_id: { type: Type.STRING, description: "Optional paused_checkpoint or interrupted job_id to resume from exact saved progress." },
          auto_apply_after_verify: { type: Type.BOOLEAN, description: "Default false. Set true ONLY when the user explicitly pre-authorized Ben to implement after sandbox testing + post-apply trace/rollback." },
          continuous_loop: { type: Type.BOOLEAN, description: "Default false. Set true when the user asks Ben to keep working nonstop in a continuous loop until finished or explicitly stopped via cancel_slot3_task." },
          fresh_start: { type: Type.BOOLEAN, description: "Default false. Unfinished Ben tasks auto-resume from saved checkpoint until cancel_slot3_task is called; set true ONLY to start a completely unrelated new task without discarding the old checkpoint." }
        },
        required: ["goal"]
      }
    },
    {
      name: "invoke_ben_toolkit",
      description: "[CAT:ESCALATION · PROBLEM ONLY] Access Ben's advanced tools (discover_pc_tools, fetch_web_page, recall_learnings, save_learning, inspect_media, inspect_web_ui, manage_background_process, recover_recycle_bin, propose_meera_update, rollback_meera_update) ONLY when normal tools fail. NEVER call inspect_web_ui to click/read tabs in MEERA Edge or Chrome — use 'browser_*' or 'click_screen_element'. Call action='list' first, then 'run'.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          action: {
            type: Type.STRING,
            enum: ["list", "run"],
            description: "'list' inspects available advanced Ben tools when stuck; 'run' executes one selected tool."
          },
          query: {
            type: Type.STRING,
            description: "For action='list': optional keyword filter (e.g. 'recycle', 'media', 'web', 'process')."
          },
          category: {
            type: Type.STRING,
            enum: ["ALL", "MEDIA_VISION", "BROWSER_AUTOMATION", "WEB_FETCH", "PROCESS_CLI", "RECOVERY", "SELF_LEARNING", "MEERA_SANDBOX_UPDATE"],
            description: "For action='list': optional category filter."
          },
          tool_name: {
            type: Type.STRING,
            description: "For action='run': exact tool name from action='list'."
          },
          args_json: {
            type: Type.STRING,
            description: "For action='run': JSON object string of arguments for tool_name (e.g. '{\"action\":\"list\"}')."
          }
        },
        required: ["action"]
      }
    },
    {
      name: "check_slot3_status",
      description: "MANDATORY whenever user asks if Ben is working, what Ben is doing, or Ben's progress/history. Returns authoritative truth: is_ben_working_right_now, active_running_job, resumable_unfinished_job (survived across restarts), recent_jobs, proposals, and learnings.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          job_id: { type: Type.STRING, description: "Optional specific job_id returned by run_slot3_engineer." }
        }
      }
    },
    {
      name: "cancel_slot3_task",
      description: "Immediately stops a currently running Ben task OR discards/drops a paused or interrupted unfinished task when the user says 'chhor do', 'band karo', 'ruko', or 'cancel karo'.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          job_id: { type: Type.STRING, description: "Optional job_id; if omitted, targets the active running or latest unfinished resumable job." }
        }
      }
    },
    {
      name: "click_by_vision",
      ...(useNonBlockingToolBehavior ? { behavior: Behavior.NON_BLOCKING } : {}),
      description: "OpenUltron-style unnamed-icon vision click fallback. Captures one screenshot, locates an icon, thumbnail, or unlabeled button visually via Gemini Flash, glides MEERA's violet-rose cursor smoothly in an arc (press Esc twice or move mouse to abort), and clicks it. Use when 'click_screen_element' (UIA + OCR) cannot find an unlabeled icon or YouTube thumbnail.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          description: { type: Type.STRING, description: "Clear visual description of what to click, e.g. 'red play button on the video', 'second video thumbnail on the right', 'three-dots menu icon'." },
          action: { type: Type.STRING, enum: ["click", "double_click", "right_click"], description: "Default 'click'." }
        },
        required: ["description"]
      }
    },
    {
      name: "run_desktop_pilot",
      ...(useNonBlockingToolBehavior ? { behavior: Behavior.NON_BLOCKING } : {}),
      description: "[CAT:INPUT/UI · PILOT MODE] Autonomous multi-step Windows Desktop Pilot loop (Observe Screen + UIA -> Plan -> Act with Violet+Rose Cursor HUD -> Verify) with automatic Checkpoint Verify-and-Resume! ALWAYS write 'goal' in concise English (e.g. 'Install Instagram from Microsoft Store'). Pass resume=true (or say 'continue'/'wahi se') to inspect current screen first, resume from the next step if prior steps are intact, or restart cleanly if not. (Do NOT call Pilot just to close a simple window — use 'close_application' first; pass normal word spelling like 'Parmita', NEVER spaced letters.) Never closes MEERA herself, aborts on Esc x2, mouse >40px, or action='stop'.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          action: { type: Type.STRING, enum: ["run", "stop"], description: "Default 'run'; pass 'stop' if the user asks to halt Pilot mid-run." },
          goal: { type: Type.STRING, description: "End-to-end GUI goal to complete (e.g. 'Open Spotify and play Liked Songs' or 'Turn on Night Light in Windows Settings')." },
          app_or_window: { type: Type.STRING, description: "Optional app or window title to focus/launch first (e.g. 'spotify', 'settings', 'chrome')." },
          max_steps: { type: Type.INTEGER, description: "Max Observe->Act steps (default 18 for multi-step/multi-app goals, max 25)." },
          resume: { type: Type.BOOLEAN, description: "True to verify the last Pilot checkpoint on screen and continue from there (or restart cleanly if screen state changed)." }
        }
      }
    },
    {
      name: "reauthorize_google_workspace",
      description: "Archives expired/old Google Workspace MCP (Gmail, Drive, Docs, Sheets) OAuth tokens and restarts the google-docs MCP server so Chrome opens a fresh Google OAuth sign-in tab. Call ONLY when the user explicitly asks to re-authorize MEERA's Gmail/Drive/Google Workspace connection (e.g. 'Google Workspace re-authorize karo', 'Gmail MCP login dubara kholo') — NEVER call when they merely want to switch profiles or accounts inside their Chrome browser window!",
      parameters: {
        type: Type.OBJECT,
        properties: {}
      }
    },
    ...getTelegramExtraToolDeclarations(),
    {
      name: "enroll_voice_speaker",
      ...(useNonBlockingToolBehavior ? { behavior: Behavior.NON_BLOCKING } : {}),
      description: "Learns a person's voiceprint locally (offline WeSpeaker ONNX) so MEERA recognizes who is speaking. Use role='owner' when the user says 'meri awaaz yaad kar lo', and role='relation' (e.g. name='Mummy', relation='mother', source='previous_speaker') when the user introduces a family member or friend.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          role: { type: Type.STRING, enum: ["owner", "relation"], description: "'owner' for the primary user, 'relation' for family/friends." },
          name: { type: Type.STRING, description: "Display label e.g. 'Owner' (or the user's known name), 'Mummy', 'Didi', 'Papa'." },
          relation: { type: Type.STRING, description: "Relation label e.g. 'owner', 'mother', 'sister', 'friend'." },
          source: { type: Type.STRING, enum: ["current_utterance", "previous_speaker"], description: "Use 'previous_speaker' when enrolling someone who just finished talking right before the user introduced them." }
        },
        required: ["role", "name"]
      }
    },
    {
      name: "set_voice_guest_access",
      description: "Temporarily allows or revokes another person speaking directly to MEERA under Voice ID lock. Call allowed=true ONLY when the owner explicitly says e.g. 'Mummy se baat karo' / 'inko jawab do'; call allowed=false when they say 'ab sirf mujhse baat karo'.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          allowed: { type: Type.BOOLEAN, description: "true to allow guest/relation temporarily, false to lock back to owner only." },
          speaker: { type: Type.STRING, description: "Optional enrolled speaker name (e.g. 'Mummy') or 'anyone' when no name is specified." },
          duration_seconds: { type: Type.INTEGER, description: "Optional auto-expiry seconds (default 120)." }
        },
        required: ["allowed"]
      }
    },
    {
      name: "manage_voice_id",
      description: "Inspect status, list enrolled speakers, check who spoke last, enable/disable Voice ID, or forget an enrolled voice.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          action: { type: Type.STRING, enum: ["status", "list", "enable", "disable", "forget_owner", "forget_speaker"], description: "Management action." },
          name: { type: Type.STRING, description: "Speaker name when action='forget_speaker'." }
        },
        required: ["action"]
      }
    },
    {
      name: "review_meera_update",
      description: "Approves (applies + builds + git commits with rollback snapshot), rejects, OR rolls back an applied MEERA update proposal when the user confirms or reports an issue.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          proposal_id: { type: Type.STRING, description: "Staged proposal_id from Ben's report." },
          decision: { type: Type.STRING, enum: ["approve", "reject", "rollback"], description: "approve, reject, or rollback based on the user's explicit command." },
          reason: { type: Type.STRING, description: "Optional reason when rejecting or rolling back." }
        },
        required: ["proposal_id", "decision"]
      }
    },
    {
      name: "manage_schedules",
      description: "Create, list, pause, resume, delete, or run persistent recurring cron schedules (min 15-min interval, e.g. '0 9 * * *' daily 9AM). Target='ben' runs background engineering/check tasks; target='meera' speaks reminders.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          action: { type: Type.STRING, enum: ["create", "list", "pause", "resume", "delete", "run_now"], description: "Schedule action." },
          id: { type: Type.STRING, description: "Schedule ID (for pause/resume/delete/run_now)." },
          label: { type: Type.STRING, description: "Readable schedule title (for create)." },
          cron_expr: { type: Type.STRING, description: "5-field cron expression (e.g. '0 9 * * *' or '*/30 * * * *')." },
          target: { type: Type.STRING, enum: ["ben", "meera"], description: "Default 'ben' or 'meera'." },
          prompt: { type: Type.STRING, description: "Instruction to execute on trigger." },
          max_runs: { type: Type.INTEGER, description: "Optional max trigger count (0 = unlimited)." }
        },
        required: ["action"]
      }
    },
    {
      name: "message_team_agent",
      description: "Directly contact/talk with Qwen (WhatsApp Brain 2) or Ben (Engineer Brain 3). Use for: (1) telling Qwen ANY rule, tone, vibe, or chat instruction — with OR without chat_id; (2) asking Qwen what she replied or why ('mode=ask'); (3) handing an escalated WhatsApp chat back to Qwen. STRICT: NEVER call target='ben' unless the user EXPLICITLY asks for Ben by name!",
      parameters: {
        type: Type.OBJECT,
        properties: {
          target: { type: Type.STRING, enum: ["qwen", "ben"], description: "Team brain to talk to ('qwen' or 'ben')." },
          message: { type: Type.STRING, description: "Exact instruction, question, or context update." },
          mode: { type: Type.STRING, enum: ["instruct", "ask", "sync"], description: "'instruct' (apply rule/handle chat), 'ask' (wait for Qwen's answer or run fast Ben query), or 'sync' (quiet state sync)." },
          chat_id: { type: Type.STRING, description: "Optional WhatsApp chat_id when targeting a specific chat." }
        },
        required: ["target", "message"]
      }
    },
    {
      name: "forgetMemory",
      description: "Permanently removes a memory from persistent storage when the user asks to forget something or when information is invalidated.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          query: {
            type: Type.STRING,
            description: "The topic, statement, or fact to locate and remove from memory."
          }
        },
        required: ["query"]
      }
    },
    {
      name: "draw_study_board",
      ...(useNonBlockingToolBehavior ? { behavior: Behavior.NON_BLOCKING } : {}),
      description: "Single INFINITE interactive teacher whiteboard (rect, circle, ellipse, diamond, poly/triangle, line, arrow, curve, text with \\n, svg). USER TOOLS AVAILABLE ON BOARD: Pen + Smart Shape/Handwriting OCR, Basic Shapes tool, Fill bucket (stores '|fill'), Direct multi-line Text tool, Mark highlighter (sends userHighlighted), Select/Group/Ungroup, Left-Click-Hold Grab & Move, Copy-Paste (Ctrl+C/V), and 'Show Meera' (sends board JPEG snapshot). TEACHING GUARDRAILS: (1) Teach step-by-step on ONE INFINITE BOARD using append=true below freeSpace (y > lastBottom+44) or on the right column — NEVER create extra slides unless asked! (2) Structure cleanly: Heading (LEFT x=40, y=32 or lastBottom+44, #fbbf24, size 24), Definition, Explanation/Example on LEFT (x=40..420) and color-coded filled Diagram on RIGHT (x=480..860) OR stacked cleanly below. (3) Use translucent fills like '|rgba(56,189,248,0.28)' inside rect/circle/ellipse/diamond/poly so diagrams look like a real teacher's colored board. (4) Use action='edit' to fix overlaps/updates in-place without wiping untouched items. (5) Call action='read' FIRST when user marks something or asks about board contents; if user refers to unconverted freehand pen ink not visible in elements, ask them to click 'Show Meera'. (6) NEVER call action='theme' unless user asks.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          action: { type: Type.STRING, enum: ["draw", "read", "edit", "erase", "move", "highlight", "undo", "clear_ink", "clear", "new_slide", "delete_slide", "prev_slide", "next_slide", "goto_slide", "zoom", "center", "pan", "font_size", "theme", "export_png", "close"], description: "draw=draw/append step-by-step (pass append=true to build progressively); read=inspect active elements, layoutMap, warnings, freeSpace & userHighlighted (from Mark tool); edit=in-place fix preserving untouched elements; move/erase/highlight/undo/clear_ink/clear/nav/view." },
          target: { type: Type.STRING, description: "Keyword, label, or numeric index ('0') matching an item on the active slide for edit/erase/move/highlight." },
          replacement: { type: Type.STRING, description: "Plain text ONLY (e.g. 'BF: +2' or substring 'BF') when editing text/label — do NOT nest 'text x,y|...' unless replacing the entire element spec." },
          dx: { type: Type.NUMBER, description: "Horizontal pixel delta in 900x560 space for action='move' or screen px for action='pan'." },
          dy: { type: Type.NUMBER, description: "Vertical pixel delta in 900x560 space for action='move' or screen px for action='pan'." },
          slide_number: { type: Type.INTEGER, description: "1-based slide number for action='goto_slide'." },
          zoom_level: { type: Type.NUMBER, description: "Target zoom scale for action='zoom' (0.25 to 4.0, e.g. 1.5)." },
          font_delta: { type: Type.INTEGER, description: "Font size step for action='font_size' (e.g. 2 for bigger A+, -2 for smaller A-)." },
          theme: { type: Type.STRING, enum: ["paper", "chalk", "toggle"], description: "Board background theme for action='theme'." },
          title: { type: Type.STRING, description: "Clear topic/step title (e.g. 'Ohm Law Circuit', 'Binary Tree Insertion', 'AVL LL Rotation')." },
          diagram_type: { type: Type.STRING, enum: ["scene", "notes", "tree", "linked_list", "array", "flow", "compare", "math", "code_trace"], description: "Prefer 'scene' with elements/svg to draw freely with circles, arrows, boxes, curves, and labels! Use 'notes' for pure text/definitions." },
          font_style: { type: Type.STRING, enum: ["handwritten", "normal", "serif", "mono"], description: "Default 'handwritten' (teacher pen style). Use 'serif' or 'normal' (Times New Roman) ONLY when the user explicitly asks for normal/computer/Times New Roman text." },
          elements: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Vector primitives in 900x560 world coords (for diagram_type='scene' or overlay). Supports optional translucent fill as p3: 'rect x,y,w,h|label|stroke|fill', 'circle cx,cy,r|label|stroke|fill', 'ellipse cx,cy,rx,ry|label|stroke|fill', 'diamond cx,cy,w,h|label|stroke|fill', 'poly x1,y1;x2,y2;x3,y3|label|stroke|fill' (triangles/polygons), 'line x1,y1,x2,y2|color|dashed', 'arrow x1,y1,x2,y2|label|color', 'curve x1,y1,cx,cy,x2,y2|label|color', 'text x,y|line1\\nline2|size|color'. Example filled box: 'rect 480,100,150,64|Root|#38bdf8|rgba(56,189,248,0.28)'." },
          svg: { type: Type.STRING, description: "Optional raw <svg viewBox='0 0 900 560'>...</svg> markup for ANY complex diagram (circuits, organic rings, waveforms, math graphs, ER/UML, axes, custom sketches) on transparent background using bright colors (#f8fafc, #38bdf8, #fbbf24, #fb7185)." },
          nodes: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Structured template items. Tree: ['30 [BF:+2]', '20->30.L']. LinkedList: ['10*', '20', 'NULL']. Array: ['50*', '30', '10^']. Flow: ['A->B']. Compare: ['Col1|Col2']." },
          notes: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Teacher board notes: definitions, rules, properties, formulas, or exam points rendered cleanly word-wrapped." },
          arrows: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Optional extra links/threads, e.g. '40 -.-> 20 [inorder thread]'." },
          highlight: { type: Type.STRING, description: "Comma-separated labels or indices to highlight in gold/coral." },
          code: { type: Type.STRING, description: "Optional short code/algorithm snippet or equations." },
          highlight_line: { type: Type.INTEGER, description: "1-based active line in code block." },
          caption: { type: Type.STRING, description: "Crisp 1-2 line formula, complexity, or key takeaway." },
          plan_prompt: { type: Type.STRING, description: "Recommended for trees, splits, rotations, graphs, flowcharts, or multi-column lessons: describe cleanly WHAT to teach/draw (e.g. 'Show B-Tree Order 3 split inserting 30 after 10,20 into root [20] -> [10],[30] with Hinglish explanation') so a dedicated reasoning planner lays out exact non-overlapping coordinates automatically!" },
          append: { type: Type.BOOLEAN, description: "True to append/continue adding onto the SAME infinite board (stacks cleanly below/beside previous drawing without creating extra slides)." },
          new_slide: { type: Type.BOOLEAN, description: "True ONLY when user explicitly asks for a separate new slide or fixed A4 page." },
          confirm: { type: Type.BOOLEAN, description: "Set true to explicitly confirm action='clear' when resetting the board." }
        },
        required: ["action"]
      }
    },
    ...(dynamicDesktopTools as any[]),
    ...(extendedMcpMetaTool ? [extendedMcpMetaTool as any] : []),
    ...baseGeminiMcpTools.map((tool: any) => {
      const isWaSend = (
        tool.name === "mcp_whatsapp_whatsapp_send_message" ||
        tool.name === "mcp_whatsapp_whatsapp_react_message" ||
        tool.name === "mcp_whatsapp_whatsapp_send_voice_note" ||
        tool.name === "mcp_whatsapp_whatsapp_generate_image" ||
        tool.name === "mcp_whatsapp_whatsapp_download_media"
      );
      if (tool.name === "mcp_youtube_getVideoDetails") {
        return {
          ...tool,
          description: `${tool.description || ""} [NEVER call this on old videoIds to check what is currently playing on the user's Chrome/screen — call 'take_screenshot' or 'list_open_windows' instead!]`
        };
      }
      if (!isWaSend) return tool;
      if (
        tool.name === "mcp_whatsapp_whatsapp_generate_image" ||
        tool.name === "mcp_whatsapp_whatsapp_download_media"
      ) {
        return {
          ...tool,
          description: `${tool.description || ""} [Wait for tool response before saying image is saved/ready/sent — NEVER claim saved unless file_path is returned! Call ONCE per requested image; use whatsapp_download_media(chat_id='13135550002@c.us', count=...) to re-download already generated images instead of re-generating; set open_after_download=true ONLY if user asked to open/preview the image itself.]`,
          ...(useNonBlockingToolBehavior ? { behavior: Behavior.NON_BLOCKING } : {})
        };
      }
      return {
        ...tool,
        description: `${tool.description || ""} [STRICT: NEVER call unless user EXPLICITLY instructs you to message/react to this exact contact or confirms a WhatsApp escalation!]`,
        ...(useNonBlockingToolBehavior ? { behavior: Behavior.NON_BLOCKING } : {})
      };
    })
  ];
  const seenToolNames = new Set<string>();
  return rawList.filter((decl: any) => {
    const nm = String(decl?.name || "");
    if (!nm || seenToolNames.has(nm)) return false;
    seenToolNames.add(nm);
    return true;
  });
}
