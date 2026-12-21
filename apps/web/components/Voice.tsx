"use client";
// Voice ordering (bonus): speak to Genie and hear the reply. Uses the browser's own speech
// recognition and speech synthesis, so there's no extra service or key. English (India) or
// Hindi. A spoken "haan" is just a message: it goes through the same confirmation gate.
import { useCallback, useEffect, useRef, useState } from "react";

type Lang = "en-IN" | "hi-IN";

interface RecognitionResult {
  0: { transcript: string };
  isFinal: boolean;
}
interface Recognition {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  start(): void;
  stop(): void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<RecognitionResult> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
}

function recognitionClass(): (new () => Recognition) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

const MUTE_KEY = "twiggy.voice.muted";

/** Text as it should be spoken: no markdown, emoji or ids. */
export function speakable(text: string): string {
  return text
    .replace(/[*_`#>|]/g, " ")
    .replace(/\[(.*?)\]\(.*?\)/g, "$1")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/\bD\d{3,4}\b|\bR\d{3}\b/g, "")
    .replace(/₹\s?(\d[\d,]*)/g, "$1 rupees")
    .replace(/\s+/g, " ")
    .trim();
}

export function useVoice(onFinal: (text: string) => void) {
  const [supported, setSupported] = useState({ listen: false, speak: false });
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState("");
  const [lang, setLang] = useState<Lang>("en-IN");
  const [muted, setMuted] = useState(false);
  const recognition = useRef<Recognition | null>(null);
  // Replies are read aloud when the user spoke the last message (a voice conversation).
  const spokeLast = useRef(false);

  useEffect(() => {
    setSupported({ listen: Boolean(recognitionClass()), speak: typeof window !== "undefined" && "speechSynthesis" in window });
    try {
      setMuted(localStorage.getItem(MUTE_KEY) === "1");
    } catch {
      /* storage unavailable */
    }
  }, []);

  const toggleMute = useCallback(() => {
    setMuted((m) => {
      try {
        localStorage.setItem(MUTE_KEY, m ? "0" : "1");
      } catch {
        /* storage unavailable */
      }
      if (!m) window.speechSynthesis?.cancel();
      return !m;
    });
  }, []);

  const stop = useCallback(() => recognition.current?.stop(), []);

  const start = useCallback(() => {
    const Klass = recognitionClass();
    if (!Klass || listening) return;
    window.speechSynthesis?.cancel(); // don't talk over the user
    const r = new Klass();
    r.lang = lang;
    r.interimResults = true;
    r.continuous = false;
    let finalText = "";
    r.onresult = (e) => {
      let partial = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) finalText += res[0].transcript;
        else partial += res[0].transcript;
      }
      setInterim(finalText + partial);
    };
    r.onerror = () => setListening(false);
    r.onend = () => {
      setListening(false);
      setInterim("");
      const text = finalText.trim();
      if (text) {
        spokeLast.current = true;
        onFinal(text);
      }
    };
    recognition.current = r;
    setListening(true);
    r.start();
  }, [lang, listening, onFinal]);

  /** Reads a finished reply aloud, if the user spoke and hasn't muted Genie. */
  const speak = useCallback(
    (text: string) => {
      if (!spokeLast.current || muted || !supported.speak) return;
      const words = speakable(text);
      if (!words) return;
      const utterance = new SpeechSynthesisUtterance(words);
      utterance.lang = lang;
      const voice = window.speechSynthesis.getVoices().find((v) => v.lang === lang) ?? window.speechSynthesis.getVoices().find((v) => v.lang.startsWith(lang.slice(0, 2)));
      if (voice) utterance.voice = voice;
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(utterance);
    },
    [lang, muted, supported.speak],
  );

  /** Typing a message ends voice mode until the mic is used again. */
  const typed = useCallback(() => {
    spokeLast.current = false;
  }, []);

  return { supported, listening, interim, lang, setLang, muted, toggleMute, start, stop, speak, typed };
}

interface ControlsProps {
  voice: ReturnType<typeof useVoice>;
  disabled: boolean;
}

/** Mic button, language switch and mute, shown next to the message box. */
export function VoiceControls({ voice, disabled }: ControlsProps) {
  if (!voice.supported.listen) {
    return (
      <span className="voice-note" title="Voice ordering needs a browser with speech recognition, such as Chrome or Edge.">
        Voice: use Chrome or Edge
      </span>
    );
  }
  return (
    <div className="voice" role="group" aria-label="Voice">
      <button
        type="button"
        className={`btn btn-quiet mic${voice.listening ? " on" : ""}`}
        onClick={voice.listening ? voice.stop : voice.start}
        disabled={disabled}
        aria-pressed={voice.listening}
        aria-label={voice.listening ? "Stop listening" : "Speak your order"}
        title={voice.listening ? "Stop listening" : "Speak your order"}
      >
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
          <path fill="currentColor" d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2Z" />
        </svg>
      </button>
      <button
        type="button"
        className="btn btn-quiet lang"
        onClick={() => voice.setLang(voice.lang === "en-IN" ? "hi-IN" : "en-IN")}
        aria-label={`Speech language: ${voice.lang === "en-IN" ? "English" : "Hindi"}. Switch`}
        title="Switch between English and Hindi"
      >
        {voice.lang === "en-IN" ? "EN" : "हि"}
      </button>
      {voice.supported.speak && (
        <button
          type="button"
          className="btn btn-quiet"
          onClick={voice.toggleMute}
          aria-pressed={voice.muted}
          aria-label={voice.muted ? "Unmute Genie's voice" : "Mute Genie's voice"}
          title={voice.muted ? "Genie's replies are muted" : "Genie reads replies aloud after you speak"}
        >
          {voice.muted ? "Muted" : "Sound on"}
        </button>
      )}
    </div>
  );
}
