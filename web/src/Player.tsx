import { useEffect, useRef, useState } from "react";

const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const WAVE_HEIGHT = 64;

/** Draws the stored peaks right away. The audio itself is only requested on play, in byte ranges. */
export function Player({ src, title, peaks, seconds }: { src: string; title: string; peaks: number[]; seconds: number }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [at, setAt] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!playing) return;
    let frame = requestAnimationFrame(function tick() {
      setAt(audio.current?.currentTime ?? 0);
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [playing]);

  function toggle() {
    const element = audio.current!;
    if (playing) return element.pause();
    for (const other of document.querySelectorAll("audio")) if (other !== element) other.pause();
    setError(false);
    element.play().catch((problem: DOMException) => problem.name !== "AbortError" && setError(true));
  }

  const loudest = Math.max(...peaks, 1);
  const bars = peaks
    .map((peak, i) => {
      const half = Math.max(1, (peak / loudest) * (WAVE_HEIGHT / 2 - 2));
      return `M${i + 0.5} ${WAVE_HEIGHT / 2 - half}V${WAVE_HEIGHT / 2 + half}`;
    })
    .join("");
  const wave = (name: string) => (
    <svg className={name} viewBox={`0 0 ${peaks.length} ${WAVE_HEIGHT}`} preserveAspectRatio="none" aria-hidden="true"><path d={bars} /></svg>
  );

  return (
    <div className="player">
      <button className="play" onClick={toggle} aria-label={`${playing ? "Pause" : "Play"} ${title}`}>
        <svg viewBox="0 0 24 24" aria-hidden="true">{playing ? <path d="M8 5.5v13M16 5.5v13" /> : <path d="M8 5.5v13l11-6.5z" />}</svg>
      </button>
      <div className="wave" style={{ "--played": `${(at / seconds) * 100}%` } as React.CSSProperties}>
        {wave("rest")}
        {wave("done")}
        <input
          type="range" min={0} max={seconds} step={0.1} value={at}
          aria-label={`Position in ${title}`} aria-valuetext={`${clock(at)} of ${clock(seconds)}`}
          onChange={(e) => { const to = Number(e.target.value); setAt(to); audio.current!.currentTime = to; }}
        />
      </div>
      <span className="time">{clock(at)} / {clock(seconds)}</span>
      <audio
        ref={audio} src={src} preload="none"
        onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setAt(0); audio.current!.currentTime = 0; }}
      />
      {error && <p className="problem" role="alert">The audio did not load. Press play to try again.</p>}
    </div>
  );
}
