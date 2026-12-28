// What the router shows around the lazily loaded interface. Kept apart from
// it: this small file is part of the main bundle.

const box = {
  position: "fixed",
  inset: 0,
  display: "grid",
  placeContent: "center",
  gap: "1rem",
  textAlign: "center",
  background: "#101426",
  color: "#f3efe8",
} as const;

export function HorizontLoading() {
  return <main style={box} aria-busy="true" />;
}

/** The chunk did not arrive (offline, or replaced by a newer deploy) or the page threw. */
export function HorizontError() {
  return (
    <main style={box}>
      <p>A Horizont nézet nem töltődött be.</p>
      <p>
        <button type="button" onClick={() => window.location.reload()} style={{ textDecoration: "underline" }}>
          Újratöltés
        </button>
        {" · "}
        <a href="#/" style={{ textDecoration: "underline" }}>
          Vissza a klasszikus nézethez
        </a>
      </p>
    </main>
  );
}
