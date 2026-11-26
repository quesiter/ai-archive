import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { Modal } from "./shared-ui.js";

type Request = { title: string; description?: string; initial?: string; action: string; dangerous?: boolean };
type Dialogs = {
  confirm: (description: string, action?: string, dangerous?: boolean) => Promise<boolean>;
  prompt: (title: string, initial?: string) => Promise<string | null>;
};

const context = createContext<Dialogs>({
  confirm: async () => false,
  prompt: async () => null,
});

export function useDialogs() { return useContext(context); }

export function DialogProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<Request | null>(null);
  const [value, setValue] = useState("");
  const resolve = useRef<((answer: string | null) => void) | null>(null);
  const location = useLocation();
  const finish = useCallback((answer: string | null) => {
    const pending = resolve.current;
    resolve.current = null;
    setRequest(null);
    pending?.(answer);
  }, []);
  useEffect(() => () => finish(null), [location.key, finish]);
  const dialogs = useMemo(() => {
    const open = (next: Request) => new Promise<string | null>(done => {
      resolve.current?.(null);
      resolve.current = done;
      setValue(next.initial ?? "");
      setRequest(next);
    });
    return {
      confirm: async (description: string, action = "确认", dangerous = false) =>
        await open({ title: "确认操作", description, action, dangerous }) !== null,
      prompt: (title: string, initial = "") => open({ title, initial, action: "保存" }),
    };
  }, []);
  return <context.Provider value={dialogs}>{children}
    {request && <Modal title={request.title} {...(request.description ? { description: request.description } : {})} onClose={() => finish(null)}>
      <form className="stack" onSubmit={event => { event.preventDefault(); finish(value); }}>
        {request.initial !== undefined && <label htmlFor="action-dialog-value">{request.title}
          <input id="action-dialog-value" data-initial-focus value={value} onChange={event => setValue(event.target.value)} />
        </label>}
        <div className="dialog-actions">
          <button className="secondary" type="button" data-initial-focus={request.initial === undefined ? true : undefined} onClick={() => finish(null)}>取消</button>
          <button type="submit" className={request.dangerous ? "danger" : undefined}>{request.action}</button>
        </div>
      </form>
    </Modal>}
  </context.Provider>;
}
