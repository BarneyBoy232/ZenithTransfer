import Icon from "./Icon.jsx";

function formatSize(bytes) {
  if (bytes == null) return "";
  const units = ["B", "KB", "MB", "GB"];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
}

function metaLine(item) {
  const who = item.dir === "out" ? "Sent" : item.from ? `From ${item.from}` : "Received";
  const size = item.size ? ` · ${formatSize(item.size)}` : "";
  return who + size;
}

async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    /* ignore */
  }
}

function Row({ item }) {
  if (item.kind === "image") {
    return (
      <div className="item">
        <div className="item__thumb">{item.url && <img src={item.url} alt={item.name || "image"} />}</div>
        <div className="item__body">
          <div className="item__name">{item.name || "image"}</div>
          <div className="item__meta">{metaLine(item)}</div>
        </div>
        {item.url && (
          <a className="item__action" href={item.url} download={item.name || "image"} aria-label="Download">
            <Icon name="download" />
          </a>
        )}
      </div>
    );
  }

  if (item.kind === "file") {
    return (
      <div className="item">
        <div className="item__icon"><Icon name="file" /></div>
        <div className="item__body">
          <div className="item__name">{item.name}</div>
          <div className="item__meta">{metaLine(item)}</div>
        </div>
        {item.url ? (
          <a className="item__action" href={item.url} download={item.name || "file"} aria-label="Download">
            <Icon name="download" />
          </a>
        ) : item.saved ? (
          <span className="item__meta item__meta--ok">saved to disk</span>
        ) : (
          <span className="item__meta">too large to keep</span>
        )}
      </div>
    );
  }

  const isLink = item.kind === "link";
  return (
    <div className="item">
      <div className="item__icon"><Icon name={isLink ? "link" : "text"} /></div>
      <div className="item__body">
        {isLink ? (
          <a className="item__name item__link" href={item.content} target="_blank" rel="noreferrer">
            {item.content}
          </a>
        ) : (
          <div className="item__name item__text">{item.content}</div>
        )}
        <div className="item__meta">{metaLine(item)}</div>
      </div>
      <button className="item__action" onClick={() => copyText(item.content)} aria-label="Copy">
        <Icon name="copy" />
      </button>
    </div>
  );
}

export default function Feed({
  items,
  transfers,
  incoming = [],
  onAccept,
  onCancel,
  label = "Activity",
  emptyText = "Anything you send or receive appears here.",
}) {
  const incomingById = new Map(incoming.map((o) => [o.transferId, o]));
  const offers = incoming.filter((o) => o.status === "pending");

  // Live progress comes from `transfers` (updated every chunk). For a large
  // incoming transfer we enrich that row with the offer's disk/relay detail.
  const active = Object.entries(transfers || {});
  // Accepted-but-not-yet-flowing incoming files, so there's no gap before the
  // first chunk arrives.
  const connecting = incoming.filter((o) => o.status === "receiving" && !transfers[o.transferId]);

  const empty =
    offers.length === 0 && active.length === 0 && connecting.length === 0 && items.length === 0;

  return (
    <section className="feed">
      {label && <div className="feed__label">{label}</div>}

      {empty && emptyText && <p className="feed__empty">{emptyText}</p>}

      {offers.map((o) => (
        <div key={o.transferId} className="offer">
          <div className="offer__icon"><Icon name="download" /></div>
          <div className="offer__body">
            <div className="offer__name">{o.name}</div>
            <div className="offer__meta">
              From {o.from}
              {o.size ? ` · ${formatSize(o.size)}` : ""} · large file
            </div>
          </div>
          <div className="offer__actions">
            <button className="btn btn--ghost btn--small" onClick={() => onCancel && onCancel(o.transferId)}>
              Decline
            </button>
            <button className="btn btn--primary btn--small" onClick={() => onAccept && onAccept(o.transferId)}>
              Save…
            </button>
          </div>
        </div>
      ))}

      {connecting.map((o) => (
        <div key={o.transferId} className="progress">
          <div className="progress__row">
            <div className="progress__label">Receiving {o.name} — connecting…</div>
            <button className="progress__cancel" onClick={() => onCancel && onCancel(o.transferId)}>Cancel</button>
          </div>
          <div className="progress__bar"><div className="progress__fill" style={{ width: "0%" }} /></div>
        </div>
      ))}

      {active.map(([id, t]) => {
        const o = incomingById.get(id);
        const pct = Math.round((t.progress || 0) * 100);
        let text;
        if (t.dir === "out") {
          text = t.waiting
            ? `Offered ${t.name} — waiting for the other device to accept`
            : `Sending ${t.name} — ${pct}%`;
        } else {
          text = `Receiving ${t.name} — ${pct}%`;
          if (o) {
            text += o.toMemory ? " · in memory" : " · to disk";
            if (o.relay) text += " · relayed (slower)";
          }
        }
        const cancellable = !!o || (t.dir === "out" && t.large);
        return (
          <div key={id} className="progress">
            <div className="progress__row">
              <div className="progress__label">{text}</div>
              {cancellable && (
                <button className="progress__cancel" onClick={() => onCancel && onCancel(id)}>Cancel</button>
              )}
            </div>
            <div className="progress__bar">
              <div className="progress__fill" style={{ width: `${pct}%` }} />
            </div>
          </div>
        );
      })}

      {items.map((item) => (
        <Row key={item.id} item={item} />
      ))}
    </section>
  );
}
