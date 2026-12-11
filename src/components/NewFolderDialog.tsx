// ============================================================================
// components/NewFolderDialog.tsx — 关联文件夹内「新建文件夹」命名弹窗
// ============================================================================

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useEscapeKey } from "../hooks/useEscapeKey";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { isImeKeyboardEvent } from "../lib/itemQuery";
import { DialogHeader } from "./DialogHeader";

export function NewFolderDialog({
  parentLabel,
  onSubmit,
  onClose,
}: {
  /** 当前所在目录名，仅用于提示 */
  parentLabel: string;
  onSubmit: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState("新建文件夹");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const trapRef = useFocusTrap<HTMLDivElement>({ active: true, autoFocus: false });

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, []);

  useEscapeKey(onClose, !saving);

  const submit = async () => {
    const name = draft.trim();
    if (!name || saving) return;
    setSaving(true);
    setError(null);
    try {
      await onSubmit(name);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message.replace(/^\[[^\]]+\]\s*/, "") : String(e));
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      data-workspace-overlay=""
      className="fixed inset-0 flex items-center justify-center p-4"
      style={{ backgroundColor: "var(--overlay-bg)", zIndex: "var(--z-editor-panel)" }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div ref={trapRef} role="dialog" aria-modal="true" aria-label="新建文件夹" className="modal-surface w-[420px] max-w-[calc(100vw-2rem)]">
        <DialogHeader title="新建文件夹" onClose={onClose} disabled={saving} />
        <div className="dialog-body space-y-2">
          <p className="text-[length:calc(12px*var(--ui-font-scale,1))] text-[var(--text-muted)]">
            将在「{parentLabel}」下创建
          </p>
          <input
            ref={inputRef}
            type="text"
            aria-label="文件夹名称"
            value={draft}
            disabled={saving}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || isImeKeyboardEvent(event)) return;
              event.preventDefault();
              void submit();
            }}
            className="input-frame min-h-10 w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-2 text-sm text-[var(--text-primary)] focus:outline-none"
          />
          {error && <p role="alert" className="text-[length:calc(12px*var(--ui-font-scale,1))] text-[var(--color-danger-ink)]">{error}</p>}
        </div>
        <div className="dialog-footer justify-end">
          <button type="button" className="action-button" disabled={saving} onClick={onClose}>
            取消
          </button>
          <button type="button" className="action-button action-button-primary" disabled={saving || !draft.trim()} onClick={() => void submit()}>
            {saving ? "创建中…" : "创建"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
