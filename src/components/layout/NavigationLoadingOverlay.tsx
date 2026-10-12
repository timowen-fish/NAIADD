import "./NavigationLoadingOverlay.css";

type NavigationLoadingOverlayProps = {
  visible: boolean;
  title?: string;
  message?: string;
};

export default function NavigationLoadingOverlay({
  visible,
  title = "Loading",
  message = "Preparing the selected page",
}: NavigationLoadingOverlayProps) {
  return (
    <div
      className={`navigation-loading-overlay ${visible ? "visible" : ""}`}
      aria-hidden={!visible}
      aria-live="polite"
      aria-busy={visible}
    >
      <div className="navigation-loading-card" role="status">
        <span className="navigation-loading-spinner" aria-hidden="true" />
        <strong>{title}</strong>
        <span>{message}</span>
      </div>
    </div>
  );
}
