import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import "./cleanup-action.css";

type ReviewTarget = { title: string; url: string };

export function CleanupAction({ targets, disabled, children, onConfirm }: {
  targets: ReviewTarget[];
  disabled: boolean;
  children: ReactNode;
  onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [review, setReview] = useState<ReviewTarget[]>([]);
  useEffect(() => {
    if (review.length) dialog.current?.showModal();
  }, [review]);
  // Keep the reviewed scope fixed even when background updates rerender the popup.
  const changed = review.length !== targets.length || review.some((item, index) => item.url !== targets[index]?.url);
  return <>
    <button type="button" className="delete-source" disabled={disabled || !targets.length}
      onClick={() => setReview(targets)}>{children}</button>
    <dialog ref={dialog} className="cleanup-confirm" aria-labelledby="cleanup-title" onClose={() => setReview([])}>
      <h1 id="cleanup-title">确认归档后永久删除 {review.length} 条原对话？</h1>
      <p>仅删除归档核验通过的原对话。删除无法撤销，未归档的历史分支也会丢失。</p>
      <ol>
        {review.map(item => <li key={item.url}><strong>{item.title}</strong><small>{item.url}</small></li>)}
      </ol>
      {changed && <p role="alert">对话已变化，请取消后重新核对。</p>}
      <form method="dialog">
        <button autoFocus>取消</button>
        <button type="button" className="delete-source" disabled={disabled || changed}
          onClick={event => {
            if (!event.nativeEvent.isTrusted || disabled || changed || !dialog.current?.open) return;
            dialog.current.close();
            onConfirm();
          }}>确认归档并删除</button>
      </form>
    </dialog>
  </>;
}
