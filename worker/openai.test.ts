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

  test("passes on what a call used, and only when it is complete", async () => {
    const usage = async (value: unknown) => (await chatWith(() => Response.json({ ...reply, usage: value })).chat([], [])).usage;
    expect(await usage({ prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } })).toEqual({ inputTokens: 10, outputTokens: 2, cachedTokens: 4 });
    expect(await usage({})).toBeUndefined();
  });

  test("leaves out tool options when there are no tools", async () => {
    const { bodies, chat } = chatWith(() => Response.json(reply));
    await chat([], []);
    expect(Object.keys(bodies[0])).toEqual(["model", "messages"]);
  });
});
