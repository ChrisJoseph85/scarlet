import { useState, type CSSProperties } from "react";
import { useVisibilityRemount } from "../../lib/uiHooks";

/** A turning ring for a moment sub-row Scarlet is at work on. */
export function WorkSpin({ className }: { className: string }) {
  const { take, ref } = useVisibilityRemount<HTMLSpanElement>();
  return <span key={take} ref={ref} className={className} aria-hidden="true" />;
}

/** A subtle counter-rotating pearlescent swirl drawn over a Working row's thumbnail while Scarlet is actively editing it. */
export function PosterShimmer() {
  const { take, ref } = useVisibilityRemount<HTMLSpanElement>();
  // Keep each frame's timing through progress updates, reordering and reopening the list.
  const [timing] = useState(() => ({
    "--work-duration": `${3 + Math.random() * 0.4}s`,
    "--work-delay": `${-Math.random() * 3}s`,
  } as CSSProperties));
  return <span key={take} ref={ref} style={timing} className="review-poster-shimmer" aria-hidden="true">
    <span className="review-poster-shimmer-swirl" />
    <span className="review-poster-shimmer-counter" />
    <span className="review-poster-shimmer-rim" />
  </span>;
}
