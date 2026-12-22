import { MEERA_CORE_REGISTRY } from "./registry";
import { pruneTools } from "./pruner";
import type { Brain } from "./types";

interface EvalCase {
  query: string;
  brain: Brain;
  expected: string;
  sticky?: string[];
}

// Real Hinglish, Hindi Devanagari & voice-ASR utterances drawn from Sourabh's sessions.
const EVAL_CASES: EvalCase[] = [
  { query: "आज मेरी मेल्स क्या-क्या आई है? पहले मेल्स पढ़कर सुनाओ", brain: "meera", expected: "mcp_google_docs_listMessages" },
  { query: "मेरा तुम मेरे रीसेंट मेल पढ़ कर सुनाओ जल्दी से", brain: "meera", expected: "mcp_google_docs_listMessages" },
  { query: "gmal male check karo unread wali", brain: "meera", expected: "mcp_google_docs_listMessages" },
  { query: "google drive files dikhao latest", brain: "meera", expected: "mcp_google_docs_listDriveFiles" },
  { query: "google docs list dikhao", brain: "meera", expected: "mcp_google_docs_listDocuments" },
  { query: "Google re-authorize kar do Gmail login dubara kholo", brain: "meera", expected: "reauthorize_google_workspace" },
  { query: "ओके तो GitHub की लेटेस्ट रिपोस क्या थी मेरी?", brain: "meera", expected: "mcp_github_search_repositories" },
  { query: "latest commits dikhao repo mein", brain: "meera", expected: "mcp_github_list_commits" },
  { query: "watsap pe usko bol de kal aa raha hu", brain: "meera", expected: "mcp_whatsapp_whatsapp_send_message" },
  { query: "Mummy ko voice note bhej de", brain: "meera", expected: "mcp_whatsapp_whatsapp_send_voice_note" },
  { query: "whatsapp pe unread message check karo", brain: "meera", expected: "mcp_whatsapp_whatsapp_get_unread_messages" },
  { query: "usko dubara message bhej de", brain: "meera", expected: "mcp_whatsapp_whatsapp_send_message", sticky: ["mcp_whatsapp_whatsapp_get_chat_messages"] },
  { query: "voice note suno kya bola usne", brain: "qwen", expected: "mcp_whatsapp_whatsapp_transcribe_voice" },
  { query: "contact number dhoondho Lalit ka", brain: "qwen", expected: "mcp_whatsapp_whatsapp_search_contacts" },
  { query: "बहन को बोल दो संभालना है", brain: "meera", expected: "message_team_agent" },
  { query: "कॉइन कुछ कह रही है क्या?", brain: "meera", expected: "message_team_agent" },
  { query: "ben kya kar raha hai status check karo", brain: "meera", expected: "check_slot3_status" },
  { query: "behan ko bug fix pe laga do", brain: "meera", expected: "run_slot3_engineer" },
  { query: "yutube pe ek gaana chalao", brain: "meera", expected: "mcp_youtube_searchVideos" },
  { query: "tum bhool gaye kya pichhli baat yaad karo", brain: "meera", expected: "recallMemory" },
  { query: "wahi wala message delete kar de", brain: "meera", expected: "mcp_whatsapp_whatsapp_delete_message" },
  { query: "is chat ke recent messages padho", brain: "qwen", expected: "mcp_whatsapp_whatsapp_get_chat_messages" },
];

const ALWAYS_ON = ["recallMemory", "message_team_agent", "find_tools"];

let hits = 0;
const misses: Array<{ query: string; expected: string; got: string[] }> = [];
const t0 = performance.now();

for (const c of EVAL_CASES) {
  const picked = pruneTools({
    query: c.query,
    brain: c.brain,
    tools: MEERA_CORE_REGISTRY,
    alwaysOnNames: ALWAYS_ON,
    stickyToolNames: c.sticky,
    maxTools: 12,
  });
  const names = picked.map((t) => t.name);
  if (names.includes(c.expected)) {
    hits += 1;
  } else {
    misses.push({ query: c.query, expected: c.expected, got: names });
  }
}

const elapsedMs = performance.now() - t0;
const recall = ((hits / EVAL_CASES.length) * 100).toFixed(1);
console.log(`PRUNER_EVAL recall@12: ${hits}/${EVAL_CASES.length} (${recall}%) | total=${elapsedMs.toFixed(2)}ms | avg=${(elapsedMs / EVAL_CASES.length).toFixed(3)}ms/query`);
if (misses.length > 0) {
  console.log("MISSES:", JSON.stringify(misses, null, 2));
  process.exit(1);
}
console.log("PRUNER_EVAL_100_PERCENT_OK");
