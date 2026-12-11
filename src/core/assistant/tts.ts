// Assistant TTS — native (renderer), Gemini TTS model (main), local stub.

import { getExtraSecret, getProviderApiKey } from "../secure-secrets";

export type TtsEngine = "native" | "gemini" | "local";

export const DEFAULT_GEMINI_TTS_MODEL = "gemini-3.1-flash-tts-preview";
export const DEFAULT_GEMINI_TTS_VOICE = "Kore";
export const TTS_GEMINI_OVERRIDE_SECRET = "ttsGeminiOverride";

export function resolveGeminiTtsApiKey(overrideFromVault?: string | null): {
  key: string | null;
  source: "override" | "provider" | "missing";
} {
  const override = String(overrideFromVault ?? getExtraSecret(TTS_GEMINI_OVERRIDE_SECRET) ?? "").trim();
  if (override) return { key: override, source: "override" };
  const provider = String(getProviderApiKey("gemini") || "").trim();
  if (provider) return { key: provider, source: "provider" };
  return { key: null, source: "missing" };
}

/** Local TTS lifecycle stub — framework TBD; never pretends to speak. */
export function ensureLocalTtsServer(_opts?: {
  port?: number;
}): { ok: false; error: string; installed: false } {
  return {
    ok: false,
    installed: false,
    error: "local TTS not installed — framework TBD",
  };
}

export interface GeminiTtsRequest {
  text: string;
  apiKey: string;
  model?: string;
  voice?: string;
  baseUrl?: string;
}

export interface GeminiTtsResult {
  ok: boolean;
  mimeType?: string;
  /** Base64 audio payload — always browser-playable WAV when ok */
  audioBase64?: string;
  error?: string;
}

/** Parse sample rate / channels from Gemini `audio/L16;rate=24000;channels=1` mime. */
function parsePcmMime(mimeType: string): { sampleRate: number; numChannels: number } {
  const rate = Number(/rate\s*=\s*(\d+)/i.exec(mimeType)?.[1] || 24000);
  const ch = Number(/channels\s*=\s*(\d+)/i.exec(mimeType)?.[1] || 1);
  return {
    sampleRate: Number.isFinite(rate) && rate > 0 ? rate : 24000,
    numChannels: Number.isFinite(ch) && ch > 0 ? ch : 1,
  };
}

function isRawPcmMime(mimeType: string): boolean {
  const m = String(mimeType || "");
  return (
    /audio\/l16/i.test(m) ||
    /codec\s*=\s*pcm/i.test(m) ||
    /audio\/pcm/i.test(m) ||
    (/;\s*rate=\d+/i.test(m) && !/audio\/(wav|wave|mpeg|mp3|ogg|webm)/i.test(m))
  );
}

/**
 * Gemini TTS returns raw L16 PCM — browsers reject it (`no supported source`).
 * Wrap PCM in a WAV container so `<audio>` / data-URLs work.
 */
export function geminiPcmToWavBase64(
  pcmBase64: string,
  mimeType = "audio/L16;rate=24000",
): { audioBase64: string; mimeType: string } {
  const rawMime = String(mimeType || "");
  if (!isRawPcmMime(rawMime) && /audio\/(wav|wave|x-wav|mpeg|mp3|ogg|webm)/i.test(rawMime)) {
    return { audioBase64: pcmBase64, mimeType: rawMime.split(";")[0].trim() || "audio/wav" };
  }
  const pcm = Buffer.from(String(pcmBase64 || ""), "base64");
  if (!pcm.length) {
    return { audioBase64: "", mimeType: "audio/wav" };
  }
  const { sampleRate, numChannels } = parsePcmMime(rawMime);
  const bitsPerSample = 16;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const dataSize = pcm.length;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // audio format = PCM
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataSize, 40);
  return {
    audioBase64: Buffer.concat([header, pcm]).toString("base64"),
    mimeType: "audio/wav",
  };
}

/**
 * Call Gemini TTS model (generateContent + AUDIO modality).
 * Fail visibly on missing key / HTTP / empty audio — no mock speech.
 */
export async function synthesizeGeminiTts(
  req: GeminiTtsRequest,
): Promise<GeminiTtsResult> {
  const text = String(req.text || "").trim();
  const apiKey = String(req.apiKey || "").trim();
  if (!text) return { ok: false, error: "nothing to speak" };
  if (!apiKey) return { ok: false, error: "no Gemini API key (provider or TTS override)" };

  const model = String(req.model || DEFAULT_GEMINI_TTS_MODEL).trim() || DEFAULT_GEMINI_TTS_MODEL;
  const voice = String(req.voice || DEFAULT_GEMINI_TTS_VOICE).trim() || DEFAULT_GEMINI_TTS_VOICE;
  const base = String(req.baseUrl || "https://generativelanguage.googleapis.com/v1beta").replace(
    /\/+$/,
    "",
  );
  const url = `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const body = {
    contents: [{ role: "user", parts: [{ text }] }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: voice },
        },
      },
    },
  };

  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const raw = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return { ok: false, error: `Gemini TTS non-JSON (${res.status}): ${raw.slice(0, 200)}` };
  }

  if (!res.ok) {
    const errObj = json.error as { message?: string } | undefined;
    return {
      ok: false,
      error: errObj?.message || `Gemini TTS HTTP ${res.status}: ${raw.slice(0, 240)}`,
    };
  }

  const candidates = json.candidates as Array<{
    content?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> };
  }> | undefined;
  const part = candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
  const data = part?.inlineData?.data;
  const rawMime = part?.inlineData?.mimeType || "audio/L16;rate=24000";
  if (!data) {
    return { ok: false, error: "Gemini TTS returned no audio data" };
  }
  const wav = geminiPcmToWavBase64(data, rawMime);
  if (!wav.audioBase64) {
    return { ok: false, error: "Gemini TTS audio decode failed" };
  }
  return { ok: true, mimeType: wav.mimeType, audioBase64: wav.audioBase64 };
}
