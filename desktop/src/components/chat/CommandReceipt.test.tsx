import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { CommandReceipt } from './CommandReceipt';
import { Message } from './Message';
import { commandReceiptMessage } from './composer-commands';

describe('CommandReceipt', () => {
  it('echoes the command in monospace and shows a one-line confirmation for simple commands', () => {
    const { container } = render(<Message message={commandReceiptMessage({
      command: '/plan',
      label: '计划模式',
      summary: '已切换到计划模式',
      status: 'done',
    })} />);

    expect(screen.getByText('/plan')).toBeTruthy();
    expect(screen.getByText('已切换到计划模式')).toBeTruthy();
    expect(container.querySelector('.command-receipt__echo')).toBeTruthy();
    expect(container.querySelector('.command-receipt__panel')).toBeNull();
    expect(screen.getByRole('listitem')).toBeTruthy();
  });

  it('renders /status as a Codex-style bordered panel with fields and a context meter', () => {
    const { container } = render(<Message message={commandReceiptMessage({
      command: '/status',
      label: '会话状态',
      summary: '',
      details: [
        { label: '模式', value: 'Code · 执行' },
        { label: '模型', value: 'pool-model' },
        { label: '权限', value: '自动编辑（本会话）' },
        { label: '工作区', value: 'D:\\CC\\trylo' },
      ],
      usage: { used: 30_000, total: 200_000, percent: 15 },
      status: 'info',
    })} />);

    expect(container.querySelector('.command-receipt__panel')).toBeTruthy();
    expect(screen.getByText('>_')).toBeTruthy();
    expect(screen.getByText('/status')).toBeTruthy();
    expect(screen.getByText('会话状态')).toBeTruthy();
    expect(screen.getByText('Code · 执行')).toBeTruthy();
    expect(screen.getByText('pool-model')).toBeTruthy();
    expect(screen.getByText('自动编辑（本会话）')).toBeTruthy();
    expect(screen.getByText('D:\\CC\\trylo')).toBeTruthy();
    const meter = screen.getByRole('progressbar', { name: '上下文用量' });
    expect(meter.getAttribute('aria-valuenow')).toBe('15');
    expect(screen.getByText('30k / 200k tokens（15%）')).toBeTruthy();
  });

  it('renders /usage as a compact panel with the meter and numeric readout', () => {
    const { container } = render(<CommandReceipt message={commandReceiptMessage({
      command: '/usage',
      label: '上下文用量',
      summary: '30k / 200k tokens（15%）',
      usage: { used: 30_000, total: 200_000, percent: 15 },
      status: 'info',
    })} />);

    expect(container.querySelector('.command-receipt__panel')).toBeTruthy();
    expect(container.querySelector('.command-receipt__usage--solo')).toBeTruthy();
    const meter = screen.getByRole('progressbar', { name: '上下文用量' });
    expect(meter.getAttribute('aria-valuenow')).toBe('15');
    expect(screen.getByText('30k / 200k tokens（15%）')).toBeTruthy();
  });

  it('renders an error receipt as a compact danger-edged panel with the command still visible', () => {
    const { container } = render(<CommandReceipt message={commandReceiptMessage({
      command: '/permissions',
      argument: 'root',
      label: '权限档位',
      summary: '未知的权限档位：root',
      hint: '可用值：read_only（只读）、ask（每次审批）',
      status: 'error',
    })} />);

    expect(screen.getByText('/permissions root')).toBeTruthy();
    expect(screen.getByText('未知的权限档位：root')).toBeTruthy();
    expect(screen.getByText('可用值：read_only（只读）、ask（每次审批）')).toBeTruthy();
    expect(container.querySelector('.command-receipt__panel')).toBeTruthy();
    expect(container.querySelector('.command-receipt')?.getAttribute('data-status')).toBe('error');
  });
});