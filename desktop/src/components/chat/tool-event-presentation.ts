import type { ToolMessage } from './types';

const VERBS: Readonly<Record<string, string>> = {
  read: '读取', read_file: '读取', readfile: '读取', view_file: '读取',
  read_pdf: '读取 PDF', read_notebook: '读取笔记本',
  view_image: '查看图片',
  list_dir: '查看目录', list_directory: '查看目录', list_files: '查看目录', ls: '查看目录',
  grep: '查找', grep_search: '查找', search_text: '搜索文本', glob: '查找', glob_files: '查找文件',
  find_by_name: '查找文件', find_files: '查找文件', search_files: '搜索',
  edit: '修改', multiedit: '修改',
  notebookedit: '修改', notebook_edit: '修改', edit_file: '修改', apply_patch: '修改', applypatch: '修改', write: '写入', write_file: '写入',
  bash: '执行', shell: '执行', exec: '执行', execute: '执行', run_command: '执行', run_shell: '执行',
  task: '委派', webfetch: '读取网页', websearch: '搜索网页',
  image_generate: '生成图片', video_generate: '创建视频任务', video_get_result: '获取视频',
  mcp_search_tools: '检索工具', officecli: '处理文档',
  listmcpresourcestool: '读取资源列表', readmcpresourcetool: '读取资源',
};

export function toolEventVerb(tool: string): string {
  const normalized = tool.toLowerCase();
  const direct = VERBS[normalized];
  if (direct) return direct;
  if (normalized.startsWith('mcp__trylo-office__')) return '处理文档';
  const suffix = normalized.split('__').at(-1);
  const mapped = suffix ? VERBS[suffix] : undefined;
  if (mapped) return mapped;
  return tool.split('__').at(-1) ?? tool;
}

export function toolEventStatus(status: ToolMessage['status']): string {
  return { pending: '待执行', running: '执行中', done: '已完成', error: '失败', interrupted: '已中断' }[status];
}

export function toolEventTarget(message: ToolMessage): string {
  const input = message.input;
  const value = input?.['file_path'] ?? input?.['path'] ?? input?.['command'] ?? input?.['url'];
  return typeof value === 'string' ? value : message.summary;
}

export function toolEventTargetLabel(message: ToolMessage): string {
  const target = toolEventTarget(message);
  return /^(read|edit|write|multiedit|notebookedit|notebook_edit)$/i.test(message.tool)
    ? target.replace(/\\/g, '/').split('/').at(-1) ?? target
    : target === '{}' ? '' : target;
}
