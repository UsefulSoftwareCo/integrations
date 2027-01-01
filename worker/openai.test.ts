import { describe, expect, test } from "bun:test";
import { DiscoveryFailure } from "../src/lib/discover.ts";
import { openAiChat } from "./openai.ts";

const reply = { choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "finish", arguments: '{"summary":"s"}' } }] } }] };

function chatWith(...responses: Array<() => Response>) {
  const bodies: Array<Record<string, unknown>> = [];
  const chat = openAiChat("sk-secret", "model-x", "https://api.test/v1", async (_url, init) => {
    bodies.push(JSON.parse(String(init.body)));
    return responses[Math.min(bodies.length, responses.length) - 1]();
  }, async () => {});
  return { bodies, chat };
}
const failure = async (run: Promise<unknown>): Promise<DiscoveryFailure> => {
  const error = await run.then(() => null, (e) => e);
  expect(error).toBeInstanceOf(DiscoveryFailure);
  return error as DiscoveryFailure;
};
const apiError = (status: number, code: string) => () =>
  Response.json({ error: { message: "Incorrect API key provided: sk-sec***ret.", type: "some_error", code } }, { status });

describe("openAiChat", () => {
  test("returns the message and its tool calls", async () => {
    const { chat } = chatWith(() => Response.json(reply));
    expect((await chat([], [{ type: "function" }])).toolCalls).toEqual([{ id: "1", name: "finish", arguments: { summary: "s" } }]);
  });

  test("fails at once when retrying cannot help, without quoting the provider", async () => {
    for (const [status, code] of [[401, "invalid_api_key"], [429, "insufficient_quota"], [404, "model_not_found"], [400, "bad_request"]] as const) {
      const { bodies, chat } = chatWith(apiError(status, code));
      const error = await failure(chat([], []));
      expect([error.detail, error.permanent, bodies.length]).toEqual([`openai ${status} ${code}`, true, 1]);
      expect(error.message).not.toContain("sk-");
    }
  });

  test("retries a passing problem", async () => {
    const { bodies, chat } = chatWith(apiError(429, "rate_limit_exceeded"), () => new Response("bad gateway", { status: 502 }), () => Response.json(reply));
    expect((await chat([], [])).toolCalls).toHaveLength(1);
    expect(bodies).toHaveLength(3);
  });

  test("fails when the problem does not pass, or the reply holds no message", async () => {
    expect((await failure(chatWith(() => new Response("", { status: 503 })).chat([], []))).permanent).toBe(false);
    expect((await failure(chatWith(() => Response.json({})).chat([], []))).detail).toBe("openai 200 no message in the reply");
  });

  test("reports every call that may be billed, and what it used when that is complete", async () => {
    const charged = async (...responses: Array<() => Response>) => {
      const charges: unknown[] = [];
      await chatWith(...responses).chat([], [], (usage) => charges.push(usage) < 2).catch(() => {});
      return charges;
    };
    const usage = { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } };
    const used = { inputTokens: 10, outputTokens: 2, cachedTokens: 4 };
    expect(await charged(() => Response.json({ ...reply, usage }))).toEqual([used]);
    expect(await charged(() => Response.json({ ...reply, usage: {} }))).toEqual([undefined]);
    expect(await charged(() => Response.json({ usage }), () => Response.json({ ...reply, usage }))).toEqual([used, used]);
    expect(await charged(() => { throw new DOMException("late", "TimeoutError"); }, () => Response.json({ ...reply, usage }))).toEqual([undefined, used]);
    // Told that the budget has no room, it doesn't try a third time.
    expect(await charged(() => Response.json({ usage }))).toEqual([used, used]);
    expect(await charged(apiError(401, "invalid_api_key"))).toEqual([]);
  });

  test("leaves out tool options when there are no tools", async () => {
    const { bodies, chat } = chatWith(() => Response.json(reply));
    await chat([], []);
    expect(Object.keys(bodies[0])).toEqual(["model", "messages"]);
  });
});
