import { DiscoveryFailure, type ChatFn, type Usage } from "../src/lib/discover.ts";

interface ChatCompletion {
  choices?: Array<{
    message?: { role: string; content?: string | null; tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
  error?: { code?: string | null; type?: string | null };
}

const TIMEOUT_MS = 120_000;
const RETRIES = 2;

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw || "{}");
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** What a reply says it used; undefined when that is incomplete. */
function usageOf(reply: ChatCompletion): Usage | undefined {
  const { prompt_tokens: inputTokens, completion_tokens: outputTokens, prompt_tokens_details: details } = reply.usage ?? {};
  return inputTokens === undefined || outputTokens === undefined ? undefined : { inputTokens, outputTokens, cachedTokens: details?.cached_tokens ?? 0 };
}

/** One turn of the discovery loop. Anything but a real assistant message is a
 * DiscoveryFailure: an API error read as an empty reply is what let failed runs
 * pass for services with nothing to integrate. */
export function openAiChat(
  apiKey: string,
  model: string,
  url: string,
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = fetch,
  wait: (ms: number) => Promise<unknown> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): ChatFn {
  const turn = async (body: string, charge: (usage: Usage | undefined) => boolean): Promise<ChatCompletion> => {
    for (let attempt = 0; ; attempt++) {
      let failure: DiscoveryFailure;
      let mayRetry = true;
      try {
        const res = await fetchImpl(url, {
          method: "POST",
          headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const reply = (await res.json().catch(() => ({}))) as ChatCompletion;
        if (res.ok) mayRetry = charge(usageOf(reply));
        if (res.ok && reply.choices?.[0]?.message) return reply;
        const code = reply.error?.code ?? reply.error?.type ?? (res.ok ? "no message in the reply" : "no error code");
        const passing = res.ok || res.status >= 500 || (res.status === 429 && code !== "insufficient_quota");
        failure = new DiscoveryFailure("model", `openai ${res.status} ${code}`, !passing);
      } catch (error) {
        // The model may have worked on it all the same.
        mayRetry = charge(undefined);
        failure = new DiscoveryFailure("model", `openai did not answer (${error instanceof Error ? error.name : "unknown"})`);
      }
      if (failure.permanent || !mayRetry || attempt >= RETRIES) throw failure;
      await wait(1500 * 2 ** attempt);
    }
  };

  return async (messages, tools, charge = () => true) => {
    // OpenAI rejects an empty `tools` array, and tool_choice without tools.
    const toolOptions = tools.length ? { tools, tool_choice: "auto", parallel_tool_calls: true } : {};
    const reply = await turn(JSON.stringify({ model, messages, ...toolOptions }), charge);
    const message = reply.choices![0]!.message!;
    const toolCalls = (message.tool_calls ?? []).map((tc) => ({ id: tc.id, name: tc.function.name, arguments: parseArgs(tc.function.arguments) }));
    return { message, toolCalls };
  };
}
