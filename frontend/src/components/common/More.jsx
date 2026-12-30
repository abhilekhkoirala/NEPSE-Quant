import { useState } from "react";

// A closed drawer. Keeps detail on the page without showing it by default, and
// builds what is inside only once it is opened.
function More({ title, children }) {
  const [opened, setOpened] = useState(false);
  return (
    <details className="more" onToggle={e => { if (e.currentTarget.open) setOpened(true); }}>
      <summary>{title}<span><span className="open-word">Show</span><span className="close-word">Hide</span></span></summary>
      {opened && <div className="more-body">{children}</div>}
    </details>
  );
}

export { More };
