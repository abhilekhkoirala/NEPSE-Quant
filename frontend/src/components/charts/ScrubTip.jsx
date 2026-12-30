// The vertical line, dot and small box that follow the pointer on a drawing.
function ScrubTip({ left, top, children }) {
  return (<>
    <div className="index-cross" style={{ left: `${left}%` }} />
    <div className="index-dot" style={{ left: `${left}%`, top: `${top}%` }} />
    <div className="index-tip" style={left > 70 ? { right: `calc(${100 - left}% + 10px)` } : { left: `calc(${left}% + 10px)` }}>{children}</div>
  </>);
}

export { ScrubTip };
