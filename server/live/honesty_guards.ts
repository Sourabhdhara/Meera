export interface HonestyGuardState {
  lastBenBluffNudgeAt: number;
  lastBenStatusBluffNudgeAt: number;
  lastQwenBluffNudgeAt: number;
  lastPilotBluffNudgeAt: number;
}

export interface HonestyGuardInput {
  meeraSpeech: string;
  dialogueHistory: Array<{ role: string; text: string }>;
  isDesktopPilotRunning: boolean;
  lastBenDispatchAt: number;
  lastBenStatusCheckAt: number;
  lastQwenDispatchAt: number;
  lastPilotStartAt: number;
  nowMs?: number;
  state: HonestyGuardState;
}

export interface HonestyGuardTrigger {
  event: string;
  chatId: string;
  guardText: string;
}

/**
 * Pure detector for Meera bluffing unexecuted Ben/Qwen/Pilot dispatches or
 * accidentally speaking internal system-instruction text aloud.
 */
export function evaluateMeeraHonestyGuards(input: HonestyGuardInput): HonestyGuardTrigger[] {
  const { meeraSpeech, dialogueHistory, isDesktopPilotRunning, state } = input;
  const bluffNow = input.nowMs ?? Date.now();
  const triggers: HonestyGuardTrigger[] = [];

  const claimedBenDispatch =
    (/(?:मैंने|अभी|मैं|abhi|main)?\s*(?:बेन|ben)\s*(?:को|ko)\s*(?:बता|बोल|काम\s*पर\s*लगा|लगा|मैसेज|भेज|कह|इंफॉर्म)\s*(?:दिया|दी|दूँगी|दूंगी|देती\s*हूँ|रही\s*हूँ|ती\s*हूँ)|(?:i(?:'ve| have|'ll| will)?\s+(?:just\s+)?(?:told|informed|messaged|assigned|delegated|tell|ask|hand(?:\s+it)?\s+(?:over\s+)?to)\s+ben)/i.test(meeraSpeech) &&
      !/(?:नहीं\s+(?:बताया|भेजा|लगाया|बोलूँगी|बोलूंगी)|didn't\s+(?:tell|assign)|won't\s+(?:tell|assign))/i.test(meeraSpeech));
  const claimedQwenDispatch =
    (/(?:मैंने|अभी|abhi)?\s*(?:क्वेन|qwen)\s*(?:को|ko)\s*(?:बता|बोल|मैसेज|भेज|कह|समझा)\s*(?:दिया|दी|दूँगी|दूंगी|देती\s*हूँ|देती\s*हूं|रही\s*हूँ|रही\s*हूं)|(?:i(?:'ve| have|'ll| will|\s+am\s+going\s+to)?\s+(?:just\s+)?(?:told|informed|messaged|instructed|tell|inform|message|sync)\s+qwen)/i.test(meeraSpeech) &&
      !/(?:नहीं\s+(?:बताया|भेजा)|didn't\s+(?:tell|message)|क्या\s+मैं|should\s+i|\?)/i.test(meeraSpeech));
  const claimedBenStatus =
    (/(?:बेन|\bben\b)/i.test(meeraSpeech) &&
      /(?:अभी\s*(?:भी\s*)?(?:काम\s*कर\s*रहा|लगा\s*(?:हुआ\s*)?है|व्यस्त\s*है)|लगा\s*हुआ\s*है|काम\s*में\s*ही\s*लगा|शुरू\s*कर\s*रहा|बना\s*रहा\s*है|पूरा\s*(?:कंप्लीट\s*)?नहीं\s*हुआ|कंप्लीट\s*नहीं\s*हुआ|रुक\s*गया\s*(?:था|है)|कोटा\s*खत्म|फिर\s*से\s*जगा|जगा\s*दिया|still\s+(?:working|running)|not\s+(?:yet\s+)?completed?|woke\s+(?:him|ben)\s+up)/i.test(meeraSpeech) &&
      !/(?:चेक\s*कर(?:के|ती)\s*(?:बताती|रही)|let\s+me\s+check)/i.test(meeraSpeech));
  const claimedInstallOrDownload =
    (/(?:इंस्टॉल\s*करने\s*(?:के\s*लिए\s*)?लगा\s*दिया|डाउनलोडिंग\s*(?:शुरू\s*हो\s*गई|चल\s*रही)|इंस्टॉल\s*(?:हो\s*रहा|शुरू\s*हो\s*गया)|install\s+karne\s+(?:ke\s+liye\s+)?laga\s+diya|downloading\s+(?:shuru|chal\s+rahi|has\s+started|is\s+in\s+progress)|started\s+(?:installing|downloading))/i.test(meeraSpeech) &&
      !/(?:नहीं\s*(?:लगाया|किया|हो\s*रहा)|didn't\s+(?:start|install)|not\s+(?:started|installing))/i.test(meeraSpeech));

  const recentUserAskedBen = dialogueHistory
    .filter((d) => d.role === "user")
    .slice(-3)
    .some((d) => /\b(?:ben|slot\s*3|continuous\s*loop)\b|बेन\s*(?:को|से)|लूप\s*में/i.test(d.text));

  if (claimedBenDispatch && !recentUserAskedBen && bluffNow - state.lastBenBluffNudgeAt > 15_000) {
    state.lastBenBluffNudgeAt = bluffNow;
    triggers.push({
      event: "STRICT_BEN_USER_ONLY_GUARD",
      chatId: "strict_ben_rule_guard",
      guardText: "[STRICT USER-ONLY BEN RULE]: The user did NOT ask for Ben! NEVER say 'main Ben ko bolti hoon' and NEVER call Ben when a tool/script fails — solve or retry it directly yourself, or explain the issue honestly to the user without mentioning Ben."
    });
  } else if (claimedBenDispatch && recentUserAskedBen && bluffNow - input.lastBenDispatchAt > 45_000 && bluffNow - state.lastBenBluffNudgeAt > 20_000) {
    state.lastBenBluffNudgeAt = bluffNow;
    triggers.push({
      event: "HONESTY_GUARD_BEN_BLUFF",
      chatId: "honesty_ben_guard",
      guardText: "[SYSTEM HONESTY GUARD]: You just told the user you told/assigned Ben WITHOUT calling 'run_slot3_engineer' or 'message_team_agent'! Do NOT bluff. Immediately call run_slot3_engineer(goal=..., auto_apply_after_verify=...) RIGHT NOW with the user's exact request (or message_team_agent(target=\"ben\", ...) if Ben is running) and confirm only after calling it."
    });
  } else if (claimedBenStatus && bluffNow - Math.max(input.lastBenStatusCheckAt, input.lastBenDispatchAt) > 25_000 && bluffNow - state.lastBenStatusBluffNudgeAt > 20_000) {
    state.lastBenStatusBluffNudgeAt = bluffNow;
    triggers.push({
      event: "HONESTY_GUARD_BEN_STATUS_BLUFF",
      chatId: "honesty_ben_status_guard",
      guardText: "[SYSTEM HONESTY GUARD]: You just stated Ben's live status or woke/resumed status WITHOUT calling 'check_slot3_status()'! NEVER guess Ben's state from stale memory or recap after reconnects. Call 'check_slot3_status()' RIGHT NOW and immediately tell the user the exact verified status."
    });
  } else if (claimedQwenDispatch && bluffNow - input.lastQwenDispatchAt > 45_000 && bluffNow - state.lastQwenBluffNudgeAt > 20_000) {
    state.lastQwenBluffNudgeAt = bluffNow;
    triggers.push({
      event: "HONESTY_GUARD_QWEN_BLUFF",
      chatId: "honesty_qwen_guard",
      guardText: "[SYSTEM HONESTY GUARD]: You just told the user you informed/instructed Qwen WITHOUT calling 'message_team_agent(target=\"qwen\", ...)'! Immediately call message_team_agent(target=\"qwen\", message=..., mode=\"instruct\") RIGHT NOW."
    });
  } else if (claimedInstallOrDownload && !isDesktopPilotRunning && bluffNow - input.lastPilotStartAt > 120_000 && bluffNow - state.lastPilotBluffNudgeAt > 20_000) {
    state.lastPilotBluffNudgeAt = bluffNow;
    triggers.push({
      event: "HONESTY_GUARD_PILOT_BLUFF",
      chatId: "honesty_pilot_guard",
      guardText: "[SYSTEM HONESTY GUARD]: You just claimed an app install/download started or is running, WITHOUT calling 'run_desktop_pilot' recently! Do NOT bluff — immediately call run_desktop_pilot(goal='Install <App> from Microsoft Store', app_or_window='Microsoft Store') RIGHT NOW, or honestly tell the user you haven't started it yet."
    });
  }

  const leakedPrompt =
    /\b(?:generic small talk lines?|recent sessions\/recap|stop immediately when done|continue warmly relative to|never apply\.\s*continue)\b/i.test(meeraSpeech);
  if (leakedPrompt) {
    triggers.push({
      event: "HONESTY_GUARD_PROMPT_LEAK",
      chatId: "honesty_prompt_leak",
      guardText: "[SYSTEM PROMPT LEAK GUARD]: You accidentally read your internal instructions aloud in English! NEVER speak prompt text aloud, and if the user asks what you just said, admit honestly that you glitched instead of denying it. Stay silent now unless the user asks you something."
    });
  }

  return triggers;
}
