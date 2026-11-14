import { Children, Fragment, isValidElement, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type SelectHTMLAttributes } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import './Select.css';

interface Props extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'multiple' | 'size'> {
  'data-testid'?: string;
}
interface Option { value: string; label: ReactNode; text: string; disabled: boolean }
interface Position { top: number; left: number; width: number; maxHeight: number }

function textOf(node: ReactNode): string {
  return Children.toArray(node).map((child) => isValidElement<{ children?: ReactNode }>(child)
    ? textOf(child.props.children) : String(child)).join('');
}
function optionsOf(children: ReactNode): Option[] {
  return Children.toArray(children).flatMap((child) => {
    if (!isValidElement<{ value?: string | number; label?: string; disabled?: boolean; children?: ReactNode }>(child)) return [];
    if (child.type === Fragment) return optionsOf(child.props.children);
    if (child.type !== 'option') return [];
    const text = child.props.label ?? textOf(child.props.children);
    return [{ value: String(child.props.value ?? text), label: child.props.label ?? child.props.children, text, disabled: !!child.props.disabled }];
  });
}

export function Select({ children, className = '', style, id, value, defaultValue, disabled, name, required, autoFocus,
  title, tabIndex, onChange, 'aria-label': label, 'aria-labelledby': labelledBy, 'aria-describedby': describedBy,
  'aria-invalid': invalid, 'data-testid': testId, ...nativeProps }: Props) {
  const unique = useId();
  const triggerId = id || `select-${unique}`;
  const listId = `${triggerId}-list`;
  const options = optionsOf(children);
  const [localValue, setLocalValue] = useState(defaultValue);
  const selected = options.findIndex((option) => option.value === String(value ?? localValue ?? options[0]?.value ?? ''));
  const [position, setPosition] = useState<Position | null>(null);
  const [active, setActive] = useState(-1);
  const trigger = useRef<HTMLButtonElement>(null);
  const native = useRef<HTMLSelectElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef({ value: '', at: 0 });
  const open = !!position && !disabled;

  const close = (restoreFocus = false) => {
    setPosition(null); search.current.value = '';
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  };
  const show = (index = selected) => {
    if (disabled || !options.some((option) => !option.disabled) || !trigger.current) return;
    const rect = trigger.current.getBoundingClientRect();
    const margin = 8;
    const width = Math.min(Math.max(rect.width, 160), window.innerWidth - margin * 2);
    const below = window.innerHeight - rect.bottom - margin - 4;
    const above = rect.top - margin - 4;
    const desired = Math.min(288, options.length * 40 + 8);
    const downward = below >= Math.min(160, desired) || below >= above;
    const maxHeight = Math.max(0, Math.min(desired, downward ? below : above));
    setActive(index >= 0 && !options[index]?.disabled ? index : options.findIndex((option) => !option.disabled));
    setPosition({ width, maxHeight, left: Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin)),
      top: downward ? rect.bottom + 4 : Math.max(margin, rect.top - maxHeight - 4) });
  };
  const choose = (index: number) => {
    const option = options[index];
    const control = native.current;
    if (!option || option.disabled || !control) return;
    if (control.value !== option.value) {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(control, option.value);
      control.dispatchEvent(new Event('change', { bubbles: true }));
    }
    close(true);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'Tab') { close(); return; }
    if (event.key === 'Escape') { if (open) { event.preventDefault(); event.stopPropagation(); close(true); } return; }
    if (['Enter', ' '].includes(event.key)) {
      event.preventDefault();
      if (open) choose(active); else show();
      return;
    }
    const enabled = options.map((option, index) => option.disabled ? -1 : index).filter((index) => index >= 0);
    if (!enabled.length) return;
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const current = enabled.indexOf(active);
      const next = event.key === 'Home' ? enabled[0] : event.key === 'End' ? enabled[enabled.length - 1]
        : enabled[(Math.max(0, current) + (event.key === 'ArrowDown' ? 1 : -1) + enabled.length) % enabled.length];
      if (open) setActive(next); else show(event.key === 'Home' || event.key === 'End' ? next : selected);
    } else if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      const now = performance.now();
      const previous = now - search.current.at < 700 ? search.current.value : '';
      const query = (previous + event.key).toLocaleLowerCase();
      search.current = { value: query, at: now };
      const repeated = [...query].every((character) => character === query[0]);
      const term = repeated ? query[0] : query;
      const start = term.length === 1 ? Math.max(0, enabled.indexOf(open ? active : selected) + 1) : 0;
      const match = [...enabled.slice(start), ...enabled.slice(0, start)].find((index) => options[index].text.toLocaleLowerCase().startsWith(term));
      if (match !== undefined) { if (open) setActive(match); else show(match); }
    }
  };

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!trigger.current?.contains(event.target as Node) && !list.current?.contains(event.target as Node)) close();
    };
    const scroll = (event: Event) => { if (!list.current?.contains(event.target as Node)) close(); };
    // Window capture runs before a surrounding dialog's Escape handler.
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); }
    };
    const resize = () => close();
    window.addEventListener('keydown', escape, true);
    document.addEventListener('pointerdown', outside, true);
    window.addEventListener('scroll', scroll, true);
    window.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('resize', resize);
    return () => {
      window.removeEventListener('keydown', escape, true);
      document.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', resize);
      window.visualViewport?.removeEventListener('resize', resize);
    };
  }, [open]);
  useEffect(() => {
    if (open) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, active, listId]);
  useEffect(() => { if (disabled) setPosition(null); }, [disabled]);

  return <>
    <select {...nativeProps} ref={native} hidden aria-hidden="true" tabIndex={-1} name={name} required={required}
      value={value ?? localValue} defaultValue={value === undefined && localValue === undefined ? defaultValue : undefined}
      disabled={disabled} onChange={(event) => { if (value === undefined) setLocalValue(event.target.value); onChange?.(event); }}>
      {children}
    </select>
    <button ref={trigger} id={triggerId} type="button" value={options[selected]?.value ?? ''} role="combobox" aria-haspopup="listbox" aria-expanded={open}
      aria-controls={open ? listId : undefined} aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
      aria-label={label} aria-labelledby={labelledBy} aria-describedby={describedBy} aria-invalid={invalid} aria-required={required}
      data-testid={testId} disabled={disabled} autoFocus={autoFocus} title={title} tabIndex={tabIndex} style={style}
      className={`os-select ${className}`} onKeyDown={onKeyDown} onClick={() => open ? close(true) : show()}
      onBlur={() => close()}>
      <span className="os-select-value">{options[selected]?.label ?? ''}</span><ChevronDown aria-hidden="true" className="os-select-chevron" size={16} />
    </button>
    {open && createPortal(<div ref={list} id={listId} role="listbox" aria-label={label} aria-labelledby={label ? undefined : triggerId}
      className="os-select-list" style={position!} onPointerDown={(event) => event.preventDefault()}>
      {options.map((option, index) => <div key={option.value} id={`${listId}-${index}`} role="option" data-value={option.value}
        aria-selected={index === selected} aria-disabled={option.disabled || undefined} data-active={index === active || undefined}
        className="os-select-option" onPointerMove={() => { if (!option.disabled) setActive(index); }} onClick={() => choose(index)}>
        <span>{option.label}</span>{index === selected && <Check size={16} aria-hidden="true" />}
      </div>)}
    </div>, document.body)}
  </>;
}
