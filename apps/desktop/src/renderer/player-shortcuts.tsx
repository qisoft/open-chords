import { Dialog } from "@base-ui/react/dialog";
import { Keyboard, X } from "lucide-react";
import { useEffect, useState } from "react";

export const speedSteps = [0.5, 0.75, 1, 1.25, 1.5];
const shortcuts = [
  ["Play / pause", "Space"],
  ["Seek 5 seconds", "←", "→"],
  ["Volume · 5%", "↓", "↑"],
  ["Playback speed", "Shift", "←", "→"],
  ["Transpose · 1 semitone", "Shift", "↓", "↑"],
  ["Mute / unmute", "M"],
  ["Karaoke", "K"],
  ["Chord shapes in karaoke", "G"],
  ["Close shapes / exit karaoke", "Esc"],
  ["Keyboard shortcuts", "?"],
];
export function PlayerShortcuts({
  pending,
  toggle,
  seek,
  volume,
  mute,
  speed,
  transpose,
  karaoke,
  shapes,
  escape,
}: {
  pending: boolean;
  toggle: () => void;
  seek: (delta: number) => void;
  volume: (delta: number) => void;
  mute: () => void;
  speed: (direction: number) => void;
  transpose: (delta: number) => void;
  karaoke: () => void;
  shapes: () => void;
  escape: () => void;
}) {
  const [open, setOpen] = useState(false);
  // Practice settings persist through revisioned saves. Apply rapid key presses
  // to the latest committed values, not the snapshot at the start of the save.
  const [steps, setSteps] = useState<Array<"left" | "right" | "up" | "down">>([]);
  useEffect(() => {
    const step = steps[0];
    if (pending || !step) return;
    setSteps((queue) => queue.slice(1));
    if (step === "left" || step === "right") speed(step === "left" ? -1 : 1);
    else transpose(step === "down" ? -1 : 1);
  }, [pending, speed, steps, transpose]);
  useEffect(() => {
    const enqueue = (step: (typeof steps)[number]) =>
      setSteps((queue) => (queue.length < 12 ? [...queue, step] : queue));
    const handle = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.metaKey ||
        event.ctrlKey ||
        open ||
        document.querySelector("[aria-modal=true],dialog[open],[role=dialog],[role=alertdialog]")
      )
        return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.matches(".lyrics-viewport") &&
        ["ArrowUp", "ArrowDown", "Space"].includes(event.code)
      )
        return;
      if (
        target instanceof Element &&
        target.closest("textarea,input:not([type=range]),[contenteditable=true],[role=textbox]")
      )
        return;
      if (
        target instanceof HTMLInputElement &&
        target.type === "range" &&
        event.code.startsWith("Arrow")
      )
        return;
      if (
        target instanceof HTMLSelectElement &&
        event.code !== "Space" &&
        !event.shiftKey &&
        event.code.startsWith("Arrow")
      )
        return;
      const keys: Record<string, () => void> = {
        Space: toggle,
        KeyK: karaoke,
        KeyG: shapes,
        KeyM: mute,
        Escape: escape,
        ArrowLeft: () => (event.shiftKey ? enqueue("left") : seek(-5)),
        ArrowRight: () => (event.shiftKey ? enqueue("right") : seek(5)),
        ArrowUp: () => (event.shiftKey ? enqueue("up") : volume(5)),
        ArrowDown: () => (event.shiftKey ? enqueue("down") : volume(-5)),
      };
      const action =
        event.key === "?" || (event.code === "Slash" && event.shiftKey)
          ? () => setOpen(true)
          : keys[event.code];
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat || event.code.startsWith("Arrow")) action();
    };
    document.addEventListener("keydown", handle, true);
    return () => document.removeEventListener("keydown", handle, true);
  });
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger
        className="shortcut-trigger"
        aria-label="Keyboard shortcuts"
        title="Keyboard shortcuts (?)"
      >
        <Keyboard size={18} />
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="model-packs-backdrop" />
        <Dialog.Popup className="model-packs shortcut-help">
          <header>
            <Dialog.Title>
              <Keyboard size={21} />
              Keyboard shortcuts
            </Dialog.Title>
            <Dialog.Close aria-label="Close">
              <X size={18} />
            </Dialog.Close>
          </header>
          {shortcuts.map(([name, ...keys]) => (
            <div key={name}>
              <span>{name}</span>
              {keys.map((key) => (
                <kbd key={key}>{key}</kbd>
              ))}
            </div>
          ))}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
