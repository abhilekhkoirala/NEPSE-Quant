import { useState } from "react";

// Which of `n` points the pointer is over in a full-width drawing.
function useScrub(n) {
  const [index, setIndex] = useState(null);
  const move = e => {
    const box = e.currentTarget.getBoundingClientRect();
    const k = Math.round(((e.clientX - box.left) / box.width) * (n - 1));
    setIndex(Math.max(0, Math.min(n - 1, k)));
  };
  const at = index != null && index < n ? index : null;
  return { index: at, left: at == null ? 0 : (at / (n - 1)) * 100, handlers: { onPointerMove: move, onPointerDown: move, onPointerLeave: () => setIndex(null) } };
}

export { useScrub };
