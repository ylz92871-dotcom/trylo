import { fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { describe, expect, it, vi } from 'vitest';
import { PermissionLevelPicker } from './PermissionLevelPicker';

function renderPicker() {
  const onChange = vi.fn();
  render(<PermissionLevelPicker level="ask" source="conversation" onChange={onChange} />);

  return {
    onChange,
    trigger: screen.getByRole('button', { name: 'Permission level: 每次审批' }),
  };
}

describe('PermissionLevelPicker keyboard navigation', () => {
  it('focuses the current option and changes permission only when confirmed', () => {
    const { onChange, trigger } = renderPicker();
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });

    const current = screen.getByRole('option', { name: /每次审批/, selected: true });
    const readOnly = screen.getByRole('option', { name: /只读/ });
    const unrestricted = screen.getByRole('option', { name: /完全自动/ });
    expect(current).toHaveFocus();

    fireEvent.keyDown(current, { key: 'End' });
    expect(unrestricted).toHaveFocus();
    fireEvent.keyDown(unrestricted, { key: 'Home' });
    fireEvent.mouseEnter(unrestricted);
    expect(readOnly).toHaveFocus();
    expect(current).toHaveAttribute('aria-selected', 'true');
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.keyDown(readOnly, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('read_only');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it.each(['Escape', 'Tab'])('closes on %s without applying the focused option', (key) => {
    const { onChange, trigger } = renderPicker();
    fireEvent.click(trigger);
    const current = screen.getByRole('option', { name: /每次审批/, selected: true });
    fireEvent.keyDown(current, { key: 'ArrowDown' });
    const next = screen.getByRole('option', { name: /自动编辑/ });

    fireEvent.keyDown(next, { key });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(trigger).toHaveFocus();
    expect(onChange).not.toHaveBeenCalled();
  });
});
