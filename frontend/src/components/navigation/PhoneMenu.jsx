import { useRef } from "react";

// Phones only: every page on one full screen, large enough to tap. The dialog
// element keeps the focus inside and closes on Escape.
function PhoneMenu({ tabs, current, onPick }) {
  const ref = useRef(null);
  const close = () => ref.current?.close();
  return (<>
    <button type="button" className="menu-open" aria-haspopup="dialog" onClick={() => ref.current?.showModal()}>Menu</button>
    <dialog ref={ref} className="menu" aria-label="Menu">
      <div className="menu-top"><span className="topbar-brand">NEPSEQuant</span><button type="button" className="menu-open" onClick={close}>Close</button></div>
      <nav className="menu-pages" aria-label="All pages">
        {tabs.map(t => (
          <button key={t.id} type="button" aria-current={t.id === current ? "page" : undefined} onClick={() => { close(); onPick(t.id); }}>{t.navLabel}</button>
        ))}
      </nav>
    </dialog>
  </>);
}

export { PhoneMenu };
