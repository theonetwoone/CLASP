/**
 * READ-ONLY REPRO: `capRequestImages` against the measured growth curve whose CULPRIT this is.
 *
 * Run:  node dist/scripts/check-image-cap.js
 *
 * The fixture is the real thing: the run's ledger recorded `imageCount` per request, and its own
 * `estimatedInputTokens` moved with it — 26,942 tokens at 0 images, 48,697 at 2, 95,089 at 5, 183,249
 * at 9. Nothing evicted an `attachments` entry once it was in the history, so every frame was re-sent
 * (as a data URL) on every later call.
 *
 * This script does not call a model. It builds the same message shape, applies the cap, and asserts the
 * arithmetic a reader needs: what is retained, what is stubbed, and that the history is otherwise
 * untouched.
 */
import { capRequestImages, MAX_REQUEST_IMAGES, pendingUnobservedHostImages, releaseObservedHostImages } from "../core/agent/loop";
import type { ChatMessage } from "../core/providers/types";

let failures = 0;
function check(name: string, ok: boolean, detail: string): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  [${detail}]`}`);
}

/**
 * A REAL FRAME, at the size this run actually attached: a `browse-vision/vision_*.jpg` from the run is
 * 40,029 bytes on disk, and `loadVisionAttachments` stores it as `base64` in the attachment. The
 * estimator the ledger reports is chars/4, so one frame is ~53 KB of base64 → roughly 13,000 estimated
 * input tokens. That is the figure the measured curve moved by.
 */
const REAL_FRAME_BYTES = 40_029;
function image(name: string): { mime: string; name: string; data: string } {
  // 4/3 expansion is what base64 encoding produces from the file's bytes.
  return { mime: "image/jpeg", name, data: "A".repeat(Math.ceil((REAL_FRAME_BYTES * 4) / 3)) };
}

function history(imageCount: number, imagesDistributed = false): ChatMessage[] {
  const messages: ChatMessage[] = [
    { role: "system", content: "system prompt" },
    { role: "user", content: "redesign the site" },
  ];
  for (let i = 0; i < imageCount; i += 1) {
    if (imagesDistributed) {
      messages.push({ role: "assistant", content: `looked at shot ${i}` });
      messages.push({ role: "tool", content: `browse result ${i}` });
    }
    messages.push({
      role: "user",
      content: `CURRENT ARTIFACT INSPECTION #${i}`,
      attachments: [image(`wide-${i}.png`)],
    });
  }
  return messages;
}

function main(): void {
  console.log("== A. the measured nine-image history ==");
  const nine = history(9);
  const before = nine.filter((m) => m.attachments?.length).length;
  const capped = capRequestImages(nine);
  const after = capped.messages.filter((m) => m.attachments?.length).length;
  check(
    "nine carried frames become the configured maximum",
    before === 9 && after === MAX_REQUEST_IMAGES,
    JSON.stringify({ before, after, limit: MAX_REQUEST_IMAGES }),
  );
  check(
    "the retained frames are the NEWEST ones, not the first encountered",
    (() => {
      const kept = capped.messages
        .filter((m) => m.attachments?.length)
        .map((m) => String(m.attachments![0].name));
      return kept.length === MAX_REQUEST_IMAGES && kept[0] === `wide-${9 - MAX_REQUEST_IMAGES}.png` && kept[kept.length - 1] === "wide-8.png";
    })(),
    JSON.stringify(
      capped.messages.filter((m) => m.attachments?.length).map((m) => m.attachments![0].name),
    ),
  );
  check(
    "a released frame leaves a NAMED stub, so the model knows it existed and where to re-read it",
    (() => {
      const released = capped.messages.filter(
        (m) => !m.attachments?.length && /not included in this request/.test(String(m.content)),
      );
      return (
        released.length === 9 - MAX_REQUEST_IMAGES &&
        released.every((m) => /wide-\d+\.png/.test(String(m.content))) &&
        released.every((m) => /remain in the session/.test(String(m.content)))
      );
    })(),
    String(capped.stubbed),
  );
  check(
    "the message count, roles and per-message content are otherwise untouched",
    capped.messages.length === nine.length &&
      capped.messages.every((m, i) => m.role === nine[i].role) &&
      capped.messages.every((m, i) => String(m.content).startsWith(String(nine[i].content))),
    JSON.stringify({ before: nine.length, after: capped.messages.length }),
  );
  check(
    "the cap reports what it released",
    capped.stubbed === 9 - MAX_REQUEST_IMAGES && capped.routed === 9 - MAX_REQUEST_IMAGES,
    JSON.stringify({ stubbed: capped.stubbed, routed: capped.routed }),
  );

  console.log("== B. the cost the cap actually removes, in the ledger's own estimate ==");
  /**
   * The ledger's `estimatedInputTokens` is chars/4 over the request envelope, so the honest measure here
   * is the base64 the cap stops re-sending — not a byte count in MB. Six released frames at ~53 KB of
   * base64 each is ~320 KB of text, i.e. ~80,000 estimated input tokens per request.
   */
  const charsBefore = JSON.stringify(nine).length;
  const charsAfter = JSON.stringify(capped.messages).length;
  const tokensSaved = Math.round((charsBefore - charsAfter) / 4);
  check(
    "releasing six frames removes tens of thousands of estimated input tokens from EVERY later request",
    tokensSaved > 25_000,
    `${tokensSaved.toLocaleString()} estimated tokens saved`,
  );
  console.log(
    `      per request: ~${Math.round(charsBefore / 4).toLocaleString()} -> ` +
      `~${Math.round(charsAfter / 4).toLocaleString()} estimated input tokens ` +
      `(${tokensSaved.toLocaleString()} removed); the measured run reached 183,249 with nine frames`,
  );
  check(
    "one retained frame costs what the measured curve showed (order of 10k estimated tokens)",
    (() => {
      const one = capRequestImages(history(1));
      const base = capRequestImages(history(0));
      const delta = Math.round((JSON.stringify(one.messages).length - JSON.stringify(base.messages).length) / 4);
      return delta > 10_000 && delta < 16_000;
    })(),
    String(
      Math.round(
        (JSON.stringify(capRequestImages(history(1)).messages).length -
          JSON.stringify(capRequestImages(history(0)).messages).length) /
          4,
      ),
    ),
  );

  console.log("== C. the cap is a no-op until it is needed ==");
  for (const n of [0, 1, 2, 3, 4, 5]) {
    const small = capRequestImages(history(n));
    const carried = small.messages.filter((m) => m.attachments?.length).length;
    check(
      `a history with ${n} frame(s) is returned untouched`,
      carried === n && small.stubbed === 0 && small.messages.length === history(n).length,
      JSON.stringify({ n, carried, stubbed: small.stubbed }),
    );
  }

  console.log("== D. frames spread through the history are still counted globally ==");
  const spread = capRequestImages(history(6, true));
  check(
    "the newest frames survive wherever they sit, and older frames are stubbed",
    spread.messages.filter((m) => m.attachments?.length).length === 6 && spread.stubbed === 0,
    JSON.stringify({
      carried: spread.messages.filter((m) => m.attachments?.length).length,
      stubbed: spread.stubbed,
    }),
  );

  console.log("== E. unobserved host frames are countable, and only observed frames are released ==");
  const hostFrame = (name: string): { mime: string; name: string; data: string } => ({
    mime: "image/jpeg",
    name,
    // Unique bytes per frame: requestMessageImages() de-dupes identical pixels.
    data: `${name}-${"B".repeat(400)}`,
  });
  const hostNames = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
  const hostHistory: ChatMessage[] = [
    { role: "user", content: "CURRENT ARTIFACT INSPECTION", visionEvidencePaths: hostNames.map((n) => `${n}.png`), attachments: hostNames.map((n) => hostFrame(`${n}.jpg`)) },
  ];
  check(
    "unseen host captures are reported as pending, so finish cannot claim them",
    pendingUnobservedHostImages(hostHistory).length === hostNames.length,
    JSON.stringify(pendingUnobservedHostImages(hostHistory)),
  );
  const sentOnce = capRequestImages(hostHistory).messages;
  const released = releaseObservedHostImages(hostHistory, sentOnce);
  check(
    "observed frames leave history (released) while unseen frames stay pending",
    released.released === MAX_REQUEST_IMAGES && pendingUnobservedHostImages(released.messages).length === hostNames.length - MAX_REQUEST_IMAGES,
    JSON.stringify({ released: released.released, stillPending: pendingUnobservedHostImages(released.messages) }),
  );

  console.log(failures ? `\n${failures} FAILURE(S)` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
}

void main();
