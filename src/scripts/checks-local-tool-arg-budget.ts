/**
 * Local native tool streams are stopped at a safe per-call argument budget
 * BEFORE the server's output allowance can truncate the JSON mid-string.
 *
 * This is a deterministic transport fixture: a local SSE server streams a
 * 60,000-character write_file payload, above the 48,000-character write cap, and
 * the provider must return a normal native call carrying an actionable
 * argumentError instead of a parsed/truncated write. It exercises the same path llama.cpp/qwen use, without loading a model.
 */
import * as http from "http";

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  [${detail ?? ""}]`}`);
}

(async () => {
  const chunks: string[] = [];
  const full = '{"path":"index.html","content":"' + "x".repeat(60_000) + '"}';
  for (let i = 0; i < full.length; i += 2_000) chunks.push(full.slice(i, i + 2_000));
  const server = http.createServer((req, res) => {
    if (!req.url?.includes("/chat/completions")) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    let n = 0;
    const timer = setInterval(() => {
      if (n === 0) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_budget", function: { name: "write_file", arguments: "" } }] } }] })}\n\n`);
      } else if (n <= chunks.length) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: chunks[n - 1] } }] } }] })}\n\n`);
      }
      n += 1;
      if (n > chunks.length) {
        clearInterval(timer);
        res.write("data: [DONE]\n\n");
        res.end();
      }
    }, 3);
  });
  await new Promise<void>((resolve) => server.listen(8095, "127.0.0.1", resolve));
  try {
    const { OpenAIProvider } = await import("../core/providers/openai");
    const provider = new OpenAIProvider({
      provider: "llamacpp",
      model: "fixture",
      baseUrl: "http://127.0.0.1:8095/v1",
      apiKey: "x",
      useServerDefaults: true,
      toolMode: "native",
    } as never, "llamacpp");
    const events = [];
    for await (const event of provider.streamChat(
      [{ role: "user", content: "write a large file" }],
      [{ name: "write_file", description: "write", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } } }],
    )) events.push(event);
    const result = events.find((event) => event.type === "result") as { result?: { toolCalls?: Array<{ name?: string; argumentError?: { message?: string; raw?: string } }> } } | undefined;
    const call = result?.result?.toolCalls?.[0];
    check(
      "oversized local write_file stream returns a correctable native argument error",
      call?.name === "write_file" &&
        !!call.argumentError &&
        /oversized|safe split|split point/i.test(String(call.argumentError.message || "")) &&
        String(call.argumentError.raw || "").length < full.length,
      JSON.stringify({ toolCalls: result?.result?.toolCalls }),
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log(failures ? `\n${failures} FAILURE(S)` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
