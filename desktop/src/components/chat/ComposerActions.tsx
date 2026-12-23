import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import { Check, Compass, Goal, Hammer, Info, MessageSquarePlus, Package, Paperclip, Plus, Settings2, SlidersHorizontal, Wrench } from 'lucide-react';
import type { ToolDestination } from '../tool-library/ToolLibraryPanel';
import { type ComposerCommand, type ComposerCommandGroup } from './composer-commands';

const GROUP_ICONS: Readonly<Record<ComposerCommandGroup, typeof MessageSquarePlus>> = {
  session: MessageSquarePlus,
  mode: Compass,
  context: SlidersHorizontal,
  settings: Settings2,
  tools: Wrench,
  info: Info,
};

export function ComposerActions(props: {
  readonly onAdd: () => void;
  readonly onGoal?: () => void;
  readonly commands?: readonly ComposerCommand[];
  readonly onCreateTool?: () => void;
  readonly onOpenTools?: (destination: ToolDestination) => void;
}): ReactElement {
  const anchor = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const close = (): void => { setOpen(false); anchor.current?.focus(); };
  const menuCommands = props.commands?.filter((command) => command.addMenu) ?? [];
  useLayoutEffect(() => {
    if (!open || !anchor.current || !menu.current) return;
    const rect = anchor.current.getBoundingClientRect();
    const height = menu.current.offsetHeight;
    const top = rect.top >= height + 16 ? rect.top - height - 8 : rect.bottom + 8;
    Object.assign(menu.current.style, {
      left: `${Math.max(8, Math.min(rect.left, window.innerWidth - menu.current.offsetWidth - 8))}px`,
      top: `${Math.max(8, Math.min(top, window.innerHeight - height - 8))}px`,
    });
    menu.current.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent): void => {
      if (!menu.current?.contains(event.target as Node) && !anchor.current?.contains(event.target as Node)) setOpen(false);
    };
    const dismiss = (): void => setOpen(false);
    document.addEventListener('pointerdown', outside); window.addEventListener('resize', dismiss); window.addEventListener('scroll', dismiss, true);
    return () => { document.removeEventListener('pointerdown', outside); window.removeEventListener('resize', dismiss); window.removeEventListener('scroll', dismiss, true); };
  }, [open]);
  return <><button ref={anchor} type="button" className="input-bar__attach" title="添加和设置" aria-label="添加和设置" aria-haspopup="menu" aria-controls={open ? menuId : undefined} aria-expanded={open} onClick={() => setOpen(value => !value)}><Plus size={19} strokeWidth={1.8} /></button>
    {open && createPortal(<div ref={menu} id={menuId} className="composer-actions" role="menu" aria-label="添加和设置" onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); close(); }
      if (event.key === 'Tab') setOpen(false);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault(); const buttons = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
      }
    }}><button type="button" role="menuitem" onClick={() => { close(); props.onAdd(); }}><Paperclip size={17} strokeWidth={1.6} /><span>添加文件或图片</span></button>
      {props.onGoal && <button type="button" role="menuitem" onClick={() => { close(); props.onGoal?.(); }}><Goal size={17} strokeWidth={1.6} /><span>设置目标</span><small>/goal</small></button>}

      {menuCommands.length > 0 && <>
        <div className="composer-actions__separator" role="separator" />
        {menuCommands.map((command) => {
          const Icon = GROUP_ICONS[command.group];
          return <button key={command.id} type="button" role="menuitem" disabled={!command.enabled}
            title={command.enabled ? command.description : command.reason ?? command.description}
            onClick={() => { if (!command.enabled) return; close(); command.run(''); }}>
            <Icon size={17} strokeWidth={1.6} aria-hidden="true" />
            <span>{command.menuLabel ?? command.label}</span>
            {command.checked && <Check size={14} aria-hidden="true" className="composer-actions__check" />}
            <small>{command.command}</small>
          </button>;
        })}
      </>}
      {(props.onCreateTool || props.onOpenTools) && <div className="composer-actions__separator" role="separator" />}
      {props.onCreateTool && <button type="button" role="menuitem" onClick={() => { close(); props.onCreateTool?.(); }}>
        <Hammer size={17} strokeWidth={1.6} aria-hidden="true" /><span>创建工具</span>
      </button>}
      {props.onOpenTools && <>
        <button type="button" role="menuitem" aria-label="我的工具" onClick={() => { close(); props.onOpenTools?.('production'); }}>
          <Wrench size={17} strokeWidth={1.6} aria-hidden="true" /><span>我的工具</span><small>/tools</small>
        </button>
        <button type="button" role="menuitem" aria-label="可安装工具" onClick={() => { close(); props.onOpenTools?.('packages'); }}>
          <Package size={17} strokeWidth={1.6} aria-hidden="true" /><span>可安装工具</span><small>/packages</small>
        </button>
      </>}
      <div className="composer-actions__hint">输入 / 查看全部指令，也可粘贴或拖入图片</div></div>, document.body)}</>;
}