import { Dialog } from "@base-ui/react/dialog";
import type { FusionAction, FusionStatus } from "@open-chords/contracts";
import { Download, Pause, Trash2, AudioLines, X } from "lucide-react";
import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { Context } from "./fusion-context.ts";
const busy = (info: FusionStatus) => ["downloading", "preparing", "removing"].includes(info.state);
export function FusionProvider({ children }: { children: ReactNode }) {
  const [info, setInfo] = useState<FusionStatus>();
  const seq = useRef(0);
  const run = useCallback(async (action: FusionAction) => {
    const ticket = ++seq.current;
    try {
      const result = await window.openChords?.models.perform({ type: "fusion", action });
      if (seq.current !== ticket) return;
      if (result?.type === "models.result") {
        setInfo(result.fusion);
        return;
      }
      throw Error("unknown status");
    } catch {
      if (ticket === seq.current)
        setInfo((old) =>
          old ? { ...old, error: "Could not check models. Try again." } : undefined,
        );
    }
  }, []);
  useEffect(() => {
    void run("status");
  }, [run]);
  useEffect(() => {
    if (!info || !busy(info)) return undefined;
    const timer = setTimeout(() => void run("status"), 700);
    return () => clearTimeout(timer);
  }, [info, run]);
  return <Context.Provider value={{ info, run }}>{children}</Context.Provider>;
}
const gb = (n: number) => (n / 1e9).toFixed(2) + " GB";
const labels = {
  missing: "Sync karaoke to the vocals",
  ready: "Word sync is ready",
  update: "Karaoke update available",
  paused: "Download paused",
  failed: "Setup interrupted",
  downloading: "Downloading karaoke models",
  preparing: "Preparing the local engine",
  removing: "Cleaning up",
};
export function KaraokeModels() {
  const ctx = useContext(Context);
  if (!ctx?.info) return null;
  return (
    <Dialog.Root
      onOpenChange={(open) => {
        if (open) ctx.run("status");
      }}
    >
      <Dialog.Trigger>
        <AudioLines size={16} aria-hidden="true" />
        Karaoke models
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="model-packs-backdrop" />
        <Dialog.Popup className="model-packs">
          <header>
            <Dialog.Title>Karaoke models</Dialog.Title>
            <Dialog.Close aria-label="Close">
              <X size={18} />
            </Dialog.Close>
          </header>
          <FusionCard settings />
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
export function FusionCard({ settings = false }: { settings?: boolean }) {
  const ctx = useContext(Context);
  const [confirm, setConfirm] = useState(false);
  if (!ctx?.info) return null;
  const { info, run } = ctx;
  const { state, received, total, disk, installed, dismissed, error } = info;
  if (!settings && (state === "ready" || (dismissed && !busy(info)))) return null;
  const partial = state === "failed" || state === "paused";
  const downloading = state === "downloading";
  return (
    <aside className="fusion-card">
      <AudioLines size={26} aria-hidden />
      <div>
        <output>
          <strong>{labels[state]}</strong>
        </output>
        <p>
          {downloading || partial
            ? gb(received) + " of " + gb(total)
            : state === "ready"
              ? "English and Russian · " + gb(disk) + " on disk"
              : "Word timing for English and Russian · " + gb(disk) + " on disk"}
        </p>
        {busy(info) && (
          <progress
            aria-label="Karaoke setup"
            max={total}
            value={downloading ? received : undefined}
          />
        )}
        <p>
          Audio stays on this device. Echora Kara weights by HCX Labs · CC BY-NC 4.0 · Noncommercial
          use only.
        </p>
        {settings && (
          <p>
            Demucs separates vocals. Echora Kara and W2V-BERT align words when you open a song with
            timed lyrics. Saved timings survive removal.
          </p>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
      <div className="fusion-actions">
        {!busy(info) && (
          <button
            onClick={() => {
              setConfirm(false);
              run("install");
            }}
          >
            <Download size={16} aria-hidden="true" />
            {partial
              ? state === "paused"
                ? "Resume"
                : "Retry"
              : state === "ready"
                ? "Repair"
                : state === "update"
                  ? "Update"
                  : "Download · " + gb(total)}
          </button>
        )}
        {downloading && (
          <button onClick={() => run("pause")}>
            <Pause size={16} aria-hidden="true" />
            Pause
          </button>
        )}
        {(partial || downloading) && <button onClick={() => run("cancel")}>Cancel</button>}
        {settings && installed && !busy(info) && (
          <button
            onClick={() => {
              if (confirm) run("remove");
              setConfirm(!confirm);
            }}
          >
            <Trash2 size={16} aria-hidden="true" />
            {confirm ? "Confirm removal" : "Remove"}
          </button>
        )}
        {confirm && <button onClick={() => setConfirm(false)}>Keep</button>}
        {!settings && !busy(info) && <button onClick={() => run("dismiss")}>Later</button>}
      </div>
    </aside>
  );
}
