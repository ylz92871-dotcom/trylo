// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readPreviewBinary } from '../../host-adapter/preview/resources';
import { CodeReasoningTranscript } from './CodeReasoningTranscript';
import { ReasoningSidePanel, extractReasoningTurns } from './ReasoningSidePanel';
import { SideTurnProcessBlock } from './SideTurnProcessBlock';
import { ToolCard } from './ToolCard';
import type { ChatMessage, ToolMessage } from './types';

vi.mock('../../host-adapter/preview/resources', () => ({
  readPreviewBinary: vi.fn(),
}));

const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function viewImageTool(id: string, path: string, meta = 'PNG 1200×900'): ToolMessage {
  return {
    id,
    kind: 'tool',
    role: 'assistant',
    createdAt: 10,
    tool: 'view_image',
    status: 'done',
    summary: '',
    input: { path },
    outputText: `${meta} path=${JSON.stringify(path)}`,
    durationMs: 42,
  };
}

beforeEach(() => {
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = vi.fn(() => `blob:img-${Math.random().toString(36).slice(2, 7)}`);
    static override revokeObjectURL = vi.fn();
  });
  vi.mocked(readPreviewBinary).mockResolvedValue(PNG_BYTES);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(readPreviewBinary).mockClear();
});

describe('Codex-style view_image visual preview across shared surfaces', () => {
  it('renders collapsible deduplicated thumbnails in SideTurnProcessBlock, supports lightbox gallery, and jumps to side panel', async () => {
    const onOpenArtifact = vi.fn();
    const onInspectInSidePanel = vi.fn();
    const showModalSpy = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    });
    const closeSpy = vi.fn(function (this: HTMLDialogElement) {
      this.removeAttribute('open');
    });
    HTMLDialogElement.prototype.showModal = showModalSpy;
    HTMLDialogElement.prototype.close = closeSpy;

    const view = render(
      <SideTurnProcessBlock
        active={true}
        turnId="turn-1"
        workspacePath="D:/work/proj"
        onOpenArtifact={onOpenArtifact}
        onInspectInSidePanel={onInspectInSidePanel}
        entries={[
          viewImageTool('t1', '.trylo/tmp/exp3/p06.png', 'PNG 1240×1754'),
          viewImageTool('t2', '.trylo/tmp/exp3/p08.png', 'PNG 1240×1754'),
        ]}
      />,
    );

    // Execution block containing view_image is collapsed by default; expanding shows the thumbnail strip
    expect(screen.queryByRole('button', { name: '预览图片 p06.png' })).toBeNull();
    fireEvent.click(view.container.querySelector('.side-process__exec-btn')!);

    await screen.findByRole('button', { name: '预览图片 p06.png' });
    expect(screen.getByRole('button', { name: '预览图片 p08.png' })).toBeTruthy();
    // Deduplicated: no redundant text rows below thumbnails inside the left execution box
    expect(view.container.querySelectorAll('.side-process__tool-btn')).toHaveLength(0);

    // Collapsible toggle hides & re-shows thumbnails cleanly
    const toggleBtn = view.container.querySelector('.side-process__image-toggle')!;
    fireEvent.click(toggleBtn);
    expect(screen.queryByRole('button', { name: '预览图片 p06.png' })).toBeNull();
    fireEvent.click(toggleBtn);
    const reopenedThumb1 = await screen.findByRole('button', { name: '预览图片 p06.png' });

    // Jumping to right panel locks onto that tool
    fireEvent.click(screen.getByRole('button', { name: '在右侧栏定位查看图片详情' }));
    expect(onInspectInSidePanel).toHaveBeenCalledWith('turn-1', { toolId: 't1' });

    fireEvent.click(reopenedThumb1);
    expect(showModalSpy).toHaveBeenCalled();
    expect(screen.getByText('1 / 2')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '下一张图片' }));
    await waitFor(() => expect(screen.getByText('2 / 2')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '在面板打开' }));
    expect(onOpenArtifact).toHaveBeenCalledWith('D:/work/proj/.trylo/tmp/exp3/p08.png');
  });

  it('keeps separated view_image calls in strict chronological order instead of lumping them together', async () => {
    const view = render(
      <SideTurnProcessBlock
        active={true}
        turnId="turn-chrono"
        workspacePath="D:/work/proj"
        entries={[
          {
            id: 'narration-0',
            kind: 'text',
            role: 'assistant',
            createdAt: 5,
            turnId: 'turn-chrono',
            text: '逐页检查输出图片。',
            frozen: true,
          },
          viewImageTool('v1', '.trylo/tmp/exp3/p06.png'),
          {
            id: 'th-between',
            kind: 'thinking',
            role: 'assistant',
            createdAt: 15,
            turn: 1,
            turnId: 'turn-chrono',
            summary: '核对第6页数据表',
            preview: '第6页数据对齐正常，继续查看第8页',
            fullLength: 16,
            partial: false,
          },
          viewImageTool('v2', '.trylo/tmp/exp3/p08.png'),
        ]}
      />,
    );

    // Expand execution block; separated view_image calls render strictly in chronological order
    expect(screen.queryByRole('button', { name: '预览图片 p06.png' })).toBeNull();
    fireEvent.click(view.container.querySelector('.side-process__exec-btn')!);

    await screen.findByRole('button', { name: '预览图片 p06.png' });
    await screen.findByRole('button', { name: '预览图片 p08.png' });

    const execBox = view.container.querySelector('.side-process__exec-box')!;
    const children = Array.from(execBox.children);
    expect(children).toHaveLength(3);
    expect(children[0]!.textContent).toContain('p06.png');
    expect(children[1]!.textContent).toContain('已思考');
    expect(children[1]!.textContent).toContain('第6页数据对齐正常');
    expect(children[2]!.textContent).toContain('p08.png');
  });

  it('renders view_image thumbnails inside ReasoningSidePanel without expanding individual tool cards', async () => {
    const messages: readonly ChatMessage[] = [
      { id: 'u-1', turnId: 'u-1', kind: 'text', role: 'user', text: 'check images', createdAt: 1 },
      { ...viewImageTool('t1', '.trylo/tmp/p05.png'), turnId: 'u-1' },
      { ...viewImageTool('t2', '.trylo/tmp/p07.png'), turnId: 'u-1' },
    ];
    const turns = extractReasoningTurns(messages, false);

    render(
      <ReasoningSidePanel
        turns={turns}
        selectedTurnId={null}
        width={420}
        workspacePath="D:/work/proj"
        onSelectTurn={vi.fn()}
        onSwitchInline={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByRole('button', { name: '预览图片 p05.png' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: '预览图片 p07.png' })).toBeTruthy();
  });

  it('keeps parity in inline CodeReasoningTranscript and standalone ToolCard, with quiet missing-file fallback', async () => {
    vi.mocked(readPreviewBinary).mockRejectedValueOnce(new Error('not found'));

    render(
      <>
        <CodeReasoningTranscript
          entries={[viewImageTool('inline-1', 'figs/missing.png')]}
          active={false}
          turnId="turn-inline"
          phaseId="phase-1"
          workspacePath="D:/work/proj"
        />
        <ToolCard
          variant="event"
          workspacePath="D:/work/proj"
          message={viewImageTool('card-1', 'figs/design.png')}
        />
      </>,
    );

    expect(await screen.findByText('原图暂不可用')).toBeTruthy();
    expect(await screen.findByRole('button', { name: '预览图片 design.png' })).toBeTruthy();
  });
});
