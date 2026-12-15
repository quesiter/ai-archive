import { useEffect, useId, useMemo, useRef, useState } from "react";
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
  const listId = useId();
  const [activeIndex, setActiveIndex] = useState(-1);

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
  const choices: SearchableOption[] = emptyLabel !== undefined && !query.trim()
    ? [{ value: "", label: emptyLabel }, ...visible] : visible;
  const active = choices[activeIndex];

  useEffect(() => {
    if (active) document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, listId, query]);

  function close() {
    if (!detailsRef.current) return;
    detailsRef.current.open = false;
    detailsRef.current.querySelector("summary")?.focus();
  }

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (detailsRef.current && !detailsRef.current.contains(event.target as Node)) {
        detailsRef.current.open = false;
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.isComposing && detailsRef.current?.open) {
        event.preventDefault();
        event.stopPropagation();
        close();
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
    close();
    setQuery("");
  }

  return (
    <details
      ref={detailsRef}
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
      }}
      className={`searchable-select ${disabled ? "is-disabled" : ""} ${className}`.trim()}
      onToggle={(event) => {
        const isOpen = event.currentTarget.open;
        if (disabled && isOpen) {
          event.currentTarget.open = false;
          return;
        }
        setOpen(isOpen);
        if (isOpen) {
          requestAnimationFrame(() => { if (detailsRef.current?.open) inputRef.current?.focus(); });
        } else {
          setQuery("");
          setActiveIndex(-1);
        }
      }}
    >
      <summary aria-label={ariaLabel} aria-disabled={disabled || undefined}>
        <span className="searchable-select-value">
          {selectedOption ? selectedOption.label : (emptyLabel ?? placeholder)}
        </span>
      </summary>
      <div className="searchable-select-menu">
        <div className="searchable-select-search">
          <input
            ref={inputRef}
            type="search"
            role="combobox"
            aria-expanded={open}
            aria-autocomplete="list"
            aria-controls={listId}
            aria-activedescendant={active ? `${listId}-${activeIndex}` : undefined}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                if (choices.length) setActiveIndex(index => event.key === "ArrowDown"
                  ? Math.min(choices.length - 1, index + 1) : index < 0 ? choices.length - 1 : Math.max(0, index - 1));
              } else if (event.key === "Enter") {
                event.preventDefault();
                if (active) selectValue(active.value);
              }
            }}
            aria-label={`搜索${ariaLabel}`}
            placeholder={placeholder}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(event.target.value.trim() ? 0 : -1);
            }}
          />
        </div>
        <div className="searchable-select-options" id={listId} role="listbox" aria-label={ariaLabel}>
          {choices.length ? (
            choices.map((option, index) => {
              const selected = option.value === value;
              return (
                <button
                  key={option.value}
                  id={`${listId}-${index}`}
                  tabIndex={-1}
                  data-active={activeIndex === index || undefined}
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
