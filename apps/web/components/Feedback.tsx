"use client";
// 👍/👎 under each finished Genie reply. A 👎 can carry a short note; the API keeps it, and
// `npm run feedback:export` turns it into an eval intent, so a bad answer becomes a test.
import { useId, useState } from "react";

export type Vote = 1 | -1;

function Thumb({ down }: { down?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" style={down ? { transform: "rotate(180deg)" } : undefined}>
      <path
        d="M7 10v11H3V10h4Zm2 11V10l4.6-7.2a1.8 1.8 0 0 1 3.3 1.3L16 9h4.3a2 2 0 0 1 2 2.3l-1.4 8A2 2 0 0 1 19 21H9Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function Feedback({
  vote,
  onVote,
  onComment,
}: {
  vote: Vote | null;
  onVote: (vote: Vote | null) => Promise<void>;
  onComment: (comment: string) => Promise<void>;
}) {
  const [note, setNote] = useState("");
  const [sent, setSent] = useState(false);
  const [failed, setFailed] = useState(false);
  const noteId = useId();

  const choose = async (next: Vote) => {
    setFailed(false);
    setSent(false);
    try {
      await onVote(vote === next ? null : next); // the same thumb again removes the vote
    } catch {
      setFailed(true);
    }
  };

  return (
    <div className="feedback">
      <div className="feedback-row">
        <button type="button" className={vote === 1 ? "on" : ""} aria-pressed={vote === 1} aria-label="Good answer" title="Good answer" onClick={() => choose(1)}>
          <Thumb />
        </button>
        <button type="button" className={vote === -1 ? "on bad" : ""} aria-pressed={vote === -1} aria-label="Bad answer" title="Bad answer" onClick={() => choose(-1)}>
          <Thumb down />
        </button>
        {vote === 1 && <span className="feedback-thanks">Thanks</span>}
        {failed && <span className="feedback-thanks">Couldn't save that. Try again.</span>}
      </div>
      {vote === -1 &&
        (sent ? (
          <p className="feedback-thanks">Thanks. This conversation will be added to Genie's tests.</p>
        ) : (
          <form
            className="feedback-note"
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await onComment(note.trim());
                setSent(true);
              } catch {
                setFailed(true);
              }
            }}
          >
            <label className="sr-only" htmlFor={noteId}>
              What went wrong?
            </label>
            <input id={noteId} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder="What went wrong? (optional)" />
            <button type="submit">Send</button>
          </form>
        ))}
    </div>
  );
}
