import { useState } from "react";

// One quiet line: a name, a few words and a figure. With onClick the whole
// line is the button.
function Line({ name, text = null, end = null, onClick, wide = false }) {
  const cls = `calm-row${wide ? " calm-wide" : ""}`;
  const body = <><span className="calm-name">{name}</span><span className="calm-text">{text}</span><span className="mono calm-end">{end}</span></>;
  return onClick ? <button type="button" className={cls} onClick={onClick}>{body}</button> : <div className={cls}>{body}</div>;
}

// The first few items, and a link for the rest.
function ShowMore({ items, first = 5, step = Infinity, render, noun = "" }) {
  const [count, setCount] = useState(first);
  const left = items.length - count;
  return (<>
    {items.slice(0, count).map(render)}
    {left > 0 && (
      <p className="calm-foot"><button type="button" className="link" onClick={() => setCount(c => c + step)}>
        Show {step < left ? `${step} more` : `the other ${left}`}{noun && ` ${noun}`}
      </button></p>
    )}
  </>);
}

export { Line, ShowMore };
