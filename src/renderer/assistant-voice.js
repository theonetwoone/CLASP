// Assistant voice — Whisper primary in Electron (Web Speech hits "network" without
// Google's backend). Web Speech only as non-Electron fallback, with Whisper on
// network / service-not-allowed. Never invent a transcript.

"use strict";

window.AssistantVoice = (() => {
  function SpeechCtor() {
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  }

  function isElectronHost() {
    return !!(window.clasp && typeof window.clasp.rpc === "function");
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const s = String(reader.result || "");
        const i = s.indexOf(",");
        resolve(i >= 0 ? s.slice(i + 1) : s);
      };
      reader.onerror = () => reject(reader.error || new Error("read failed"));
      reader.readAsDataURL(blob);
    });
  }

  /**
   * Open the same mic Windows/macOS treat as the system default recording device.
   * Avoid enumerateDevices()[0] — that is often a different hardware input than
   * Sound settings → Input.
   */
  async function openSystemMicStream() {
    const processed = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };
    // Ordered attempts: OS default → communications (Win) → any default → raw.
    const attempts = [
      { ...processed, deviceId: { exact: "default" } },
      { ...processed, deviceId: { ideal: "default" } },
      { ...processed, deviceId: { ideal: "communications" } },
      { ...processed },
      { deviceId: { ideal: "default" } },
      true,
    ];
    let lastErr = null;
    for (const audio of attempts) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia(
          audio === true ? { audio: true } : { audio },
        );
        const track = stream.getAudioTracks()[0] || null;
        const settings = track?.getSettings?.() || {};
        const label = String(track?.label || settings.deviceId || "system default").trim();
        return { stream, label, deviceId: settings.deviceId || "" };
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error("microphone unavailable");
  }

  /**
   * MediaRecorder → main-process Whisper.
   * @param {{ onPartial?: (t: string) => void, onFinal?: (t: string) => void, onError?: (msg: string) => void, onEnd?: () => void }} handlers
   */
  function startWhisper(handlers) {
    if (!navigator.mediaDevices?.getUserMedia) {
      return {
        error: "microphone API unavailable — type your task instead",
      };
    }
    if (typeof MediaRecorder === "undefined") {
      return {
        error: "MediaRecorder missing — type your task instead",
      };
    }
    if (!window.clasp?.rpc) {
      return { error: "voice RPC unavailable — type your task instead" };
    }

    let aborted = false;
    let committed = false;
    let recorder = null;
    let stream = null;
    const chunks = [];

    const cleanupStream = () => {
      try {
        if (stream) {
          for (const t of stream.getTracks()) t.stop();
        }
      } catch {
        /* ignore */
      }
      stream = null;
    };

    const finish = async () => {
      cleanupStream();
      if (aborted || !committed) {
        if (handlers.onEnd) handlers.onEnd();
        return;
      }
      const mimeType = recorder?.mimeType || "audio/webm";
      const blob = new Blob(chunks, { type: mimeType });
      if (!blob.size) {
        if (handlers.onError) handlers.onError("no audio captured");
        if (handlers.onEnd) handlers.onEnd();
        return;
      }
      if (handlers.onPartial) handlers.onPartial("Transcribing…");
      try {
        const audioBase64 = await blobToBase64(blob);
        if (aborted) {
          if (handlers.onEnd) handlers.onEnd();
          return;
        }
        const envelope = await window.clasp.rpc("assistantTranscribeAudio", {
          audioBase64,
          mimeType,
        });
        if (aborted) {
          if (handlers.onEnd) handlers.onEnd();
          return;
        }
        const res = envelope?.ok === true ? envelope.result : null;
        if (!res?.ok || !String(res.text || "").trim()) {
          if (handlers.onError) {
            handlers.onError(
              res?.error || envelope?.error || "transcription failed",
            );
          }
        } else if (handlers.onFinal) {
          handlers.onFinal(String(res.text).trim());
        }
      } catch (err) {
        if (!aborted && handlers.onError) {
          handlers.onError(err instanceof Error ? err.message : String(err));
        }
      }
      if (handlers.onEnd) handlers.onEnd();
    };

    void (async () => {
      try {
        const opened = await openSystemMicStream();
        if (aborted) {
          for (const t of opened.stream.getTracks()) t.stop();
          return;
        }
        stream = opened.stream;
        const prefer =
          MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
            ? "audio/webm;codecs=opus"
            : MediaRecorder.isTypeSupported("audio/webm")
              ? "audio/webm"
              : "";
        recorder = prefer
          ? new MediaRecorder(stream, { mimeType: prefer })
          : new MediaRecorder(stream);
        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size) chunks.push(ev.data);
        };
        recorder.onerror = () => {
          if (!aborted && handlers.onError) handlers.onError("mic recorder error");
        };
        recorder.onstop = () => {
          void finish();
        };
        recorder.start(250);
        const shortLabel = opened.label.length > 42
          ? `${opened.label.slice(0, 40)}…`
          : opened.label;
        if (handlers.onPartial) {
          handlers.onPartial(`Listening… · ${shortLabel || "system mic"}`);
        }
      } catch (err) {
        const msg =
          err?.name === "NotAllowedError"
            ? "microphone permission denied"
            : err?.name === "NotFoundError"
              ? "no microphone found — check Windows Sound input device"
            : err instanceof Error
              ? err.message
              : String(err);
        if (!aborted && handlers.onError) handlers.onError(msg);
      }
    })();

    return {
      mode: "whisper",
      cancel() {
        aborted = true;
        committed = false;
        try {
          if (recorder && recorder.state !== "inactive") recorder.stop();
          else cleanupStream();
        } catch {
          cleanupStream();
        }
        if (handlers.onEnd) handlers.onEnd();
      },
      stop() {
        this.cancel();
      },
      commit() {
        if (aborted) return;
        committed = true;
        try {
          if (recorder && recorder.state !== "inactive") recorder.stop();
          else if (!recorder) {
            aborted = true;
            if (handlers.onError) handlers.onError("mic not ready");
            cleanupStream();
            if (handlers.onEnd) handlers.onEnd();
          }
        } catch (err) {
          if (handlers.onError) {
            handlers.onError(err instanceof Error ? err.message : String(err));
          }
        }
      },
    };
  }

  /**
   * @param {{ onPartial?: (t: string) => void, onFinal?: (t: string) => void, onError?: (msg: string) => void, onEnd?: () => void }} handlers
   */
  function startWebSpeech(handlers) {
    const Ctor = SpeechCtor();
    if (!Ctor) {
      return startWhisper(handlers);
    }
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = "en-US";
    let aborted = false;
    let committed = false;
    let finals = "";
    let interim = "";
    let handedOff = false;

    const snapshot = () => {
      const t = `${finals} ${interim}`.replace(/\s+/g, " ").trim();
      return t;
    };

    const handoffToWhisper = () => {
      if (handedOff || aborted || committed) return;
      handedOff = true;
      aborted = true;
      try {
        rec.stop();
      } catch {
        /* ignore */
      }
      if (handlers.onPartial) handlers.onPartial("Switching to local mic…");
      const session = startWhisper(handlers);
      // Replace control surface: caller still holds this object — proxy methods.
      if (session.error) {
        if (handlers.onError) handlers.onError(session.error);
        if (handlers.onEnd) handlers.onEnd();
        return;
      }
      api._delegate = session;
    };

    const api = {
      mode: "webspeech",
      _delegate: null,
      cancel() {
        if (api._delegate) {
          api._delegate.cancel();
          return;
        }
        aborted = true;
        committed = false;
        try {
          rec.stop();
        } catch {
          /* ignore */
        }
        if (handlers.onEnd) handlers.onEnd();
      },
      stop() {
        this.cancel();
      },
      commit() {
        if (api._delegate) {
          api._delegate.commit();
          return;
        }
        if (aborted || committed) return;
        committed = true;
        try {
          rec.stop();
        } catch {
          const text = snapshot();
          if (text && handlers.onFinal) handlers.onFinal(text);
          else if (handlers.onError) handlers.onError("no speech heard");
          if (handlers.onEnd) handlers.onEnd();
        }
      },
    };

    rec.onresult = (ev) => {
      if (aborted || handedOff) return;
      let nextFinal = "";
      let nextInterim = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const r = ev.results[i];
        const t = String(r?.[0]?.transcript || "");
        if (r.isFinal) nextFinal += t;
        else nextInterim += t;
      }
      if (nextFinal) finals = `${finals} ${nextFinal}`.replace(/\s+/g, " ").trim();
      interim = nextInterim.trim();
      const live = snapshot();
      if (live && handlers.onPartial) handlers.onPartial(live);
    };
    rec.onerror = (ev) => {
      if (aborted || committed || handedOff) return;
      const code = String(ev?.error || "speech-error");
      if (code === "no-speech" || code === "aborted") return;
      if (code === "network" || code === "service-not-allowed") {
        handoffToWhisper();
        return;
      }
      const msg =
        code === "not-allowed"
          ? "microphone permission denied"
          : `voice error: ${code}`;
      if (handlers.onError) handlers.onError(msg);
    };
    rec.onend = () => {
      if (handedOff) return;
      if (aborted) {
        if (handlers.onEnd) handlers.onEnd();
        return;
      }
      if (committed) {
        const text = snapshot();
        if (text && handlers.onFinal) handlers.onFinal(text);
        else if (handlers.onError) handlers.onError("no speech heard");
        if (handlers.onEnd) handlers.onEnd();
        return;
      }
      try {
        rec.start();
      } catch {
        if (handlers.onEnd) handlers.onEnd();
      }
    };
    try {
      rec.start();
    } catch (err) {
      return {
        error: err instanceof Error ? err.message : String(err),
      };
    }
    return api;
  }

  /**
   * @param {{ onPartial?: (t: string) => void, onFinal?: (t: string) => void, onError?: (msg: string) => void, onEnd?: () => void }} handlers
   * @returns {{ stop: () => void, cancel?: () => void, commit?: () => void, mode?: string } | { error: string }}
   */
  function start(handlers) {
    // Electron: Whisper first — Web Speech almost always fails with "network".
    if (isElectronHost()) {
      return startWhisper(handlers);
    }
    if (SpeechCtor()) {
      return startWebSpeech(handlers);
    }
    return startWhisper(handlers);
  }

  return {
    start,
    available: () =>
      !!SpeechCtor() ||
      !!(navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined"),
  };
})();
