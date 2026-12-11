/**
 * THE POSITIVE VERDICT — the distinctiveness question, at the level where the claim lives.
 *
 * See `core/agent/distinctiveness.ts`. What these checks pin:
 *
 *   (a) the question is asked ONCE, verbatim, and the answer is stored as it came back — no
 *       keyword matching, no scoring, no rewriting by the host;
 *   (b) a template-shaped answer that says so is recorded as that, and a specific answer is
 *       recorded as itself: the difference in the record is the model's words, not a list;
 *   (c) an EMPTY answer and a question that was NEVER ASKED are different records, because
 *       "said nothing distinctive" must not be reportable as "was never asked";
 *   (d) it refuses nothing: the call has no path to a finish decision at all, and a provider
 *       failure returns a report rather than throwing.
 *
 * Revert proof: return `empty: false` for an empty answer → (c) goes red; drop the verbatim
 * answer → (a) and (b) go red.
 *
 * The caller supplies the assertion sink, so this module never imports smoke4.
 */
type CheckFn = (name: string, ok: boolean, detail?: string) => void;

const SPECIFIC_ANSWER =
  "The seam arithmetic uses the project's own 18mm reveal rather than the usual 20mm, and the facade band was set from the measured stone course, so a template's centring would be wrong here.";

export async function runDistinctivenessCheck(checkFn: CheckFn): Promise<void> {
  const check: CheckFn = typeof checkFn === "function"
    ? checkFn
    : (name, ok, detail) => {
        console.log(`${ok === false ? "  FAIL" : "  ok  "} ${name}${detail ? ` :: ${detail}` : ""}`);
      };
  const { askDistinctiveness, DISTINCTIVENESS_QUESTION } = await import("../core/agent/distinctiveness");
  const { MockProvider } = await import("../core/providers/mock");

  const scripted = (text: string) => new MockProvider([{ match: () => true, reply: { text } }]);
  const seen: Array<{ role: string; content: string }[]> = [];
  const probing = new MockProvider([{ match: () => true, reply: { text: SPECIFIC_ANSWER } }]);
  const originalChat = probing.chat.bind(probing);
  probing.chat = (async (messages: never, tools: never, opts: never) => {
    seen.push(messages as never);
    return originalChat(messages, tools, opts);
  }) as typeof probing.chat;

  const specific = await askDistinctiveness({
    provider: probing,
    task: "detail the facade at the measured reveal",
    summary: "delivered the facade detail",
  });
  const asked = seen[0] || [];
  check(
    "(a) the question is put once, verbatim, and the answer is stored exactly as it came back",
    seen.length === 1 &&
      asked.some((message) => message.content.includes(DISTINCTIVENESS_QUESTION)) &&
      specific.asked === true &&
      specific.answer === SPECIFIC_ANSWER &&
      specific.empty === false &&
      specific.question === DISTINCTIVENESS_QUESTION,
    JSON.stringify({ calls: seen.length, asked: specific.asked, empty: specific.empty, answer: specific.answer.slice(0, 90) }),
  );

  const templateShaped = await askDistinctiveness({
    provider: scripted("Nothing: this is the generic facade detail any template would produce. The boilerplate would read the same."),
    task: "detail the facade",
  });
  check(
    "(b) a template-shaped answer is recorded as the model wrote it, and nothing here decides what 'generic' means",
    templateShaped.asked === true &&
      templateShaped.empty === false &&
      /any template would produce/.test(templateShaped.answer) &&
      templateShaped.answer !== specific.answer,
    JSON.stringify({ template: templateShaped.answer.slice(0, 110) }),
  );

  const emptyAnswer = await askDistinctiveness({ provider: scripted("   "), task: "detail the facade" });
  const noProvider = await askDistinctiveness({ provider: null, task: "detail the facade" });
  check(
    "(c) an empty answer and a question never asked are different records",
    emptyAnswer.asked === true &&
      emptyAnswer.empty === true &&
      /empty answer/.test(String(emptyAnswer.reason)) &&
      noProvider.asked === false &&
      noProvider.empty === true &&
      /no provider/.test(String(noProvider.reason)),
    JSON.stringify({ empty: emptyAnswer, neverAsked: noProvider }),
  );

  const failing = {
    name: "failing",
    capabilities: () => ({ vision: false, tools: false, streaming: false }),
    chat: async () => {
      throw new Error("provider died");
    },
  };
  const failed = await askDistinctiveness({ provider: failing as never, task: "detail the facade" });
  check(
    "(d) a provider failure is a report, not an exception and not a verdict",
    failed.asked === false && /provider died/.test(String(failed.reason)),
    JSON.stringify({ failed }),
  );
}
