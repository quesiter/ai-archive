import { useEffect, useMemo, useRef, useState } from "react";
import { filterConversationTags } from "./conversation-list.js";

export interface SearchableOption {
  value: string;
  label: string;
  meta?: string | undefined;
}

const MAX_VISIBLE_OPTIONS = 80;

/**
 * Searchable dropdown selector that renders at most 80 filtered options at once
 * to avoid mounting thousands of native <option> nodes on large archives.
 */
export function SearchableSelect({
  value,
  onChange,
  options,
  placeholder = "搜索…",
  emptyLabel,
  disabled = false,
  ariaLabel,
  className = "",
}: {
  value: string;
  onChange: (value: string) => void;
  options: SearchableOption[];
  placeholder?: string;
  emptyLabel?: string;
  disabled?: boolean;
  ariaLabel: string;
  className?: string;
}) {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);

  const selectedOption = useMemo(
    () => options.find((option) => option.value === value) ?? null,
    [options, value],
  );

  const filtered = useMemo(() => {
    if (!query.trim()) return options;
    return filterConversationTags(
      options.map((option) => ({ ...option, name: option.label })),
      query,
    );
  }, [options, query]);

  const visible = filtered.slice(0, MAX_VISIBLE_OPTIONS);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (detailsRef.current && !detailsRef.current.contains(event.target as Node)) {
        detailsRef.current.open = false;
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && detailsRef.current?.open) {
        event.stopPropagation();
        detailsRef.current.open = false;
      }
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  function selectValue(nextValue: string) {
    onChange(nextValue);
    if (detailsRef.current) detailsRef.current.open = false;
    setQuery("");
  }

  return (
    <details
      ref={detailsRef}
      className={`searchable-select ${disabled ? "is-disabled" : ""} ${className}`.trim()}
      onToggle={(event) => {
        const isOpen = event.currentTarget.open;
        if (disabled && isOpen) {
          event.currentTarget.open = false;
          return;
        }
        setOpen(isOpen);
        if (isOpen) {
          requestAnimationFrame(() => inputRef.current?.focus());
        } else {
          setQuery("");
        }
      }}
    >
      <summary aria-label={ariaLabel} aria-disabled={disabled || undefined}>
        <span className="searchable-select-value">
          {selectedOption ? selectedOption.label : (emptyLabel ?? placeholder)}
        </span>
      </summary>
      <div className="searchable-select-menu" role="listbox" aria-label={ariaLabel}>
        <div className="searchable-select-search">
          <input
            ref={inputRef}
            type="search"
            aria-label={`搜索${ariaLabel}`}
            placeholder={placeholder}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <div className="searchable-select-options">
          {emptyLabel !== undefined && !query.trim() && (
            <button
              type="button"
              role="option"
              aria-selected={value === ""}
              className={`searchable-select-option ${value === "" ? "selected" : ""}`}
              onClick={() => selectValue("")}
            >
              <span>{emptyLabel}</span>
            </button>
          )}
          {visible.length ? (
            visible.map((option) => {
              const selected = option.value === value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`searchable-select-option ${selected ? "selected" : ""}`}
                  onClick={() => selectValue(option.value)}
                >
                  <span>{option.label}</span>
                  {option.meta && <small>{option.meta}</small>}
                </button>
              );
            })
          ) : (
            <div className="searchable-select-empty">没有匹配项</div>
          )}
        </div>
        {filtered.length > MAX_VISIBLE_OPTIONS && (
          <div className="searchable-select-footer">
            仅展示前 {MAX_VISIBLE_OPTIONS} / {filtered.length} 项，请输入关键词缩小范围
          </div>
        )}
      </div>
    </details>
  );
}
