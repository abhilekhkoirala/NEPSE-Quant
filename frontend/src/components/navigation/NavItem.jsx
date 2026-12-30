// Plain text menu item. The current page is brighter and heavier, nothing else.
function NavItem({ label, active, onClick }) {
  return (
    <button onClick={onClick} aria-current={active ? "page" : undefined} className={`topbar-nav-item${active ? " active" : ""}`}>
      {label}
    </button>
  );
}

export { NavItem };
