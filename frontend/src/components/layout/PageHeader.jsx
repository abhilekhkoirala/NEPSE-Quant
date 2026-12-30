// Page title, one supporting line and an optional main action.
function PageHeader({ title, subtitle = null, right = null }) {
  return (
    <div className="page-header">
      <div>
        <h1 className="page-header-title">{title}</h1>
        {subtitle && <p className="page-header-subtitle">{subtitle}</p>}
      </div>
      {right && <div>{right}</div>}
    </div>
  );
}

export { PageHeader };
