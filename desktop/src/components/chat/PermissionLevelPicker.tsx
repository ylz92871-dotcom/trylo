// Shared Code and Work control. The composer supplies the effective level and
// applies changes to the active conversation.
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
} from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  ChevronDown,
  Eye,
  Hand,
  ShieldAlert,
  SlidersHorizontal,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import {
  describeLevel,
  PERMISSION_LEVELS,
  type PermissionLevel,
} from '../../permission/permission-policy';
import { usePresenceTransition } from '../../utils/use-presence-transition';

const ICONS: Readonly<Record<PermissionLevel, LucideIcon>> = {
  read_only: Eye,
  ask: Hand,
  workspace_write: Wrench,
  unrestricted: ShieldAlert,
};

export interface PermissionLevelPickerProps {
  readonly level: PermissionLevel;
  readonly source: 'settings' | 'conversation';
  /** The selected permission will take effect once the current turn ends. */
  readonly pendingNextTurn?: boolean;
  readonly disabled?: boolean;
  readonly onChange: (level: PermissionLevel) => void;
  readonly ariaLabel?: string;
  /** Monotonic request counter: a `/permissions` command opens this picker once per bump. */
  readonly openRequest?: number;
}

export function PermissionLevelPicker(props: PermissionLevelPickerProps): ReactElement {
  const [open, setOpen] = useState(false);
  const handledOpenRequest = useRef(props.openRequest ?? 0);
  useEffect(() => {
    const request = props.openRequest ?? 0;
    if (request === handledOpenRequest.current) return;
    handledOpenRequest.current = request;
    if (!props.disabled) setOpen(true);
  }, [props.openRequest, props.disabled]);
  const presence = usePresenceTransition(open, 110);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const id = useId();
  const current = describeLevel(props.level) ?? describeLevel('read_only');

  useLayoutEffect(() => {
    if (!open) return undefined;
    const popup = popupRef.current;
    const trigger = triggerRef.current;
    if (!popup || !trigger) return undefined;

    const viewportInset = 8;
    const gap = 8;
    const place = (event?: Event): void => {
      if (event?.target instanceof Node && popup.contains(event.target)) return;
      const anchor = trigger.getBoundingClientRect();
      const above = anchor.top - gap - viewportInset;
      const below = window.innerHeight - anchor.bottom - gap - viewportInset;
      const fitsAbove = popup.scrollHeight + popup.offsetHeight - popup.clientHeight <= above;
      const opensBelow = !fitsAbove && below > above;
      const left = Math.min(anchor.left, window.innerWidth - popup.offsetWidth - viewportInset);
      popup.dataset.placement = opensBelow ? 'below' : 'above';
      popup.style.left = `${Math.max(viewportInset, left)}px`;
      popup.style.top = opensBelow ? `${anchor.bottom + gap}px` : '';
      popup.style.bottom = opensBelow ? '' : `${window.innerHeight - anchor.top + gap}px`;
      popup.style.maxHeight = `${Math.max(0, opensBelow ? below : above)}px`;
    };

    place();
    listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onOutsidePointer = (event: PointerEvent): void => {
      if (!(event.target instanceof Node)) return;
      if (triggerRef.current?.contains(event.target) || popupRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onOutsidePointer);
    return () => document.removeEventListener('pointerdown', onOutsidePointer);
  }, [open]);

  useEffect(() => {
    if (props.disabled) setOpen(false);
  }, [props.disabled]);

  const closeAndRestore = (): void => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  const select = (level: PermissionLevel): void => {
    props.onChange(level);
    closeAndRestore();
  };

  const onOptionKeyDown = (event: KeyboardEvent<HTMLLIElement>, index: number): void => {
    const options = listRef.current?.children;
    if (!options) return;

    let nextIndex = index;
    switch (event.key) {
      case 'Tab':
        // Resume the natural tab order from the trigger, outside the portal.
        closeAndRestore();
        return;
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        closeAndRestore();
        return;
      case 'Enter':
      case ' ':
        event.preventDefault();
        select(PERMISSION_LEVELS[index]!.value);
        return;
      case 'ArrowDown':
        nextIndex = (index + 1) % options.length;
        break;
      case 'ArrowUp':
        nextIndex = (index - 1 + options.length) % options.length;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = options.length - 1;
        break;
      default:
        return;
    }

    event.preventDefault();
    (options[nextIndex] as HTMLElement | undefined)?.focus();
  };

  return (
    <div className="permission-picker">
      <button
        ref={triggerRef}
        type="button"
        className="permission-picker__trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={props.ariaLabel ?? `Permission level: ${current.label}`}
        aria-describedby={props.pendingNextTurn ? `${id}-pending` : undefined}
        disabled={props.disabled}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <SlidersHorizontal size={14} strokeWidth={1.7} aria-hidden="true" />
        <span className="permission-picker__trigger-label">{current.shortLabel}</span>
        {props.pendingNextTurn && (
          <span id={`${id}-pending`} className="permission-picker__pending">下轮生效</span>
        )}
        <ChevronDown size={12} strokeWidth={1.7} aria-hidden="true" className="permission-picker__caret" />
      </button>

      {presence.mounted && createPortal(
        <div
          ref={popupRef}
          className="permission-picker__menu"
          data-motion-state={presence.state}
          aria-hidden={!open || undefined}
          onBlur={(event) => {
            const target = event.relatedTarget;
            if (target && target !== triggerRef.current && !event.currentTarget.contains(target)) {
              setOpen(false);
            }
          }}
        >
          <div className="permission-picker__header">
            <span id={`${id}-title`}>会话权限</span>
            <span id={`${id}-source`} className="permission-picker__source">
              {props.source === 'conversation' ? '会话单独设置' : '使用全局默认'}
            </span>
          </div>
          <ul
            ref={listRef}
            id={id}
            role="listbox"
            aria-labelledby={`${id}-title`}
            aria-describedby={`${id}-source`}
            className="permission-picker__list"
          >
            {PERMISSION_LEVELS.map((level, index) => {
              const Icon = ICONS[level.value];
              const isCurrent = level.value === current.value;
              const titleId = `${id}-${level.value}-title`;
              const descriptionId = `${id}-${level.value}-description`;
              return (
                <li
                  key={level.value}
                  role="option"
                  tabIndex={-1}
                  aria-selected={isCurrent}
                  aria-labelledby={titleId}
                  aria-describedby={descriptionId}
                  className="permission-picker__item"
                  onClick={() => select(level.value)}
                  onKeyDown={(event) => onOptionKeyDown(event, index)}
                >
                  <Icon className="permission-picker__item-icon" size={16} strokeWidth={1.7} aria-hidden="true" />
                  <div className="permission-picker__item-content">
                    <span id={titleId} className="permission-picker__item-label">
                      {level.shortLabel}
                      {level.risk === 'recommended' && (
                        <span className="permission-picker__recommendation">推荐</span>
                      )}
                    </span>
                    <div id={descriptionId} className="permission-picker__item-desc">
                      {level.description}
                      {level.risk === 'high' && (
                        <span className="permission-picker__item-warn">
                          <span className="permission-picker__risk-label">高风险</span>
                          <span>可能执行任意命令或修改项目外文件。</span>
                        </span>
                      )}
                    </div>
                  </div>
                  {isCurrent && (
                    <Check className="permission-picker__item-mark" size={16} strokeWidth={2} aria-hidden="true" />
                  )}
                </li>
              );
            })}
          </ul>
        </div>,
        document.body,
      )}
    </div>
  );
}
