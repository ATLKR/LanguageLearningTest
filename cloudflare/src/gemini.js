import { modes, expressions, gestures, avatarCue } from "./teacher.js";

export const tools = [
  { googleSearch: {} },
  { functionDeclarations: [{
    name: "set_mode",
    description: "Update the lesson mode when your teaching style changes. Continue the lesson without announcing the switch.",
    behavior: "BLOCKING",
    parameters: {
      type: "OBJECT",
      properties: { mode: { type: "STRING", enum: modes } },
      required: ["mode"],
    },
  }, {
    name: "show_cue",
    description: "Perform one brief expression and hand gesture together just before speaking. Use neutral or none for the unused part.",
    behavior: "BLOCKING",
    parameters: {
      type: "OBJECT",
      properties: {
        expression: { type: "STRING", enum: expressions }, gesture: { type: "STRING", enum: gestures },
      },
      required: ["expression", "gesture"],
    },
  }] },
];

export function handleTools(event, send, emit, setMode) {
  const calls = event.toolCall?.functionCalls;
  if (Array.isArray(calls)) {
    const canceled = event.toolCallCancellation?.ids;
    const seen = new Set(Array.isArray(canceled) ? canceled : []);
    const functionResponses = [];
    let shown = false;
    for (const call of calls) {
      const { id, name, args } = call ?? {};
      if (typeof id !== "string" || !id || seen.has(id)) continue;
      seen.add(id);
      const cue = !shown && name === "show_cue" && args && Object.keys(args).length === 2 && avatarCue(args);
      if (cue) {
        shown = true;
        emit(cue);
      }
      const valid = cue || name === "set_mode" && typeof args?.mode === "string" &&
        Object.keys(args).length === 1 && setMode(args.mode);
      const response = valid ? { result: "ok" } : { error: "Unsupported function or invalid arguments" };
      functionResponses.push({ id, name, response });
    }
    if (functionResponses.length) send({ toolResponse: { functionResponses } });
  }

  const metadata = event.serverContent?.groundingMetadata;
  if (!metadata) return;
  const links = [];
  if (Array.isArray(metadata.groundingChunks)) {
    for (const chunk of metadata.groundingChunks) {
      const { uri, title } = chunk?.web ?? {};
      if (typeof uri !== "string") continue;
      let url;
      try { url = new URL(uri); } catch { continue; }
      if (url.protocol !== "https:" || url.username || url.password) continue;
      links.push({ title: typeof title === "string" && title || url.hostname, url: uri });
    }
  }
  // Google supplies display markup. The UI must isolate it from the calling page.
  const markup = metadata.searchEntryPoint?.renderedContent;
  const suggestions = typeof markup === "string" ? markup : "";
  if (links.length || suggestions) emit({ type: "sources", links, suggestions });
}
