import { useEffect, useRef, useState } from "react";

// Connect two devices with a short typeable code — the desktop-friendly way to
// pair (no camera for a QR, no link to carry across). One device shows a code,
// the other types it in. Works on the current matchmaker; no server needed.
export default function CodeConnect({ startCode, joinByCode, brokerReady, devices = [] }) {
  const [mode, setMode] = useState(null); // null | 'show' | 'enter'
  const [code, setCode] = useState("");
  const [entry, setEntry] = useState("");
  const [status, setStatus] = useState(null); // { ok, reason } | 'connecting'
  const [linked, setLinked] = useState([]); // names of devices that linked while showing
  const hostRef = useRef(null); // { stop } handle for the live code
  const baselineRef = useRef(null); // device ids present when the code went up

  // Always retire a live code when this panel unmounts or the user backs out.
  useEffect(() => {
    return () => {
      if (hostRef.current) hostRef.current.stop();
    };
  }, []);

  // While a code is showing, tell this device when another one links to it —
  // otherwise, in the computer-to-computer case, the shower just stares at a code.
  useEffect(() => {
    if (mode !== "show" || !baselineRef.current) return;
    const fresh = devices.filter((d) => !baselineRef.current.has(d.id));
    if (fresh.length) {
      setLinked((prev) => [...prev, ...fresh.map((d) => d.name)]);
      baselineRef.current = new Set(devices.map((d) => d.id)); // keep the code live for more
    }
  }, [devices, mode]);

  const showCode = () => {
    setMode("show");
    setCode("");
    setLinked([]);
    baselineRef.current = new Set(devices.map((d) => d.id));
    if (hostRef.current) hostRef.current.stop();
    hostRef.current = startCode((c) => setCode(c));
  };

  const stopShowing = () => {
    if (hostRef.current) {
      hostRef.current.stop();
      hostRef.current = null;
    }
    setCode("");
    setLinked([]);
    baselineRef.current = null;
    setMode(null);
  };

  const connect = () => {
    setStatus("connecting");
    joinByCode(entry, (res) => {
      if (res && res.ok) {
        setStatus({ ok: true });
        setEntry("");
      } else {
        setStatus({ ok: false, reason: (res && res.reason) || "couldn't connect" });
      }
    });
  };

  const prettyCode = code ? `${code.slice(0, 3)} ${code.slice(3)}` : "";

  return (
    <section className="codeconn">
      <h3 className="section-title">Link with a code</h3>
      <p className="section-sub">
        Link two devices by code instead of a QR code — ideal for computer to computer. Show a code on one, type it on the other.
      </p>

      {mode === null && (
        <div className="codeconn__choice">
          <button className="btn btn--primary btn--small" onClick={showCode}>
            Show a code
          </button>
          <button
            className="btn btn--ghost btn--small"
            onClick={() => {
              setMode("enter");
              setStatus(null);
            }}
          >
            Enter a code
          </button>
        </div>
      )}

      {mode === "show" && (
        <div className="codeconn__show">
          {code ? (
            <>
              <div className="codeconn__code" aria-label="your code">
                {prettyCode}
              </div>
              {linked.length > 0 && (
                <p className="codeconn__ok">Linked ✓ {linked.join(", ")}</p>
              )}
              <p className="codeconn__hint">
                On your other device, open this panel, tap <strong>Enter a code</strong>, and type it. The same code works for more devices until you tap Done.
              </p>
            </>
          ) : (
            <p className="codeconn__hint">Getting a code…</p>
          )}
          <button className="btn btn--ghost btn--small" onClick={stopShowing}>
            Done
          </button>
        </div>
      )}

      {mode === "enter" && (
        <div className="codeconn__enter">
          <div className="codeconn__row">
            <input
              className="codeconn__input"
              value={entry}
              autoFocus
              maxLength={9}
              placeholder="e.g. 7F3 K9Q"
              onChange={(e) => {
                setEntry(e.target.value);
                if (status) setStatus(null);
              }}
              onKeyDown={(e) => e.key === "Enter" && entry.trim() && connect()}
            />
            <button
              className="btn btn--primary btn--small"
              disabled={!entry.trim() || status === "connecting"}
              onClick={connect}
            >
              {status === "connecting" ? "Linking…" : "Link"}
            </button>
            <button
              className="btn btn--ghost btn--small"
              onClick={() => {
                setMode(null);
                setStatus(null);
                setEntry("");
              }}
            >
              Back
            </button>
          </div>
          {!brokerReady && (
            <p className="codeconn__warn">This device isn't ready yet — give it a moment.</p>
          )}
          {status && status !== "connecting" && (
            <p className={status.ok ? "codeconn__ok" : "codeconn__bad"}>
              {status.ok ? "Found it — linking now…" : `Couldn't connect: ${status.reason}`}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
