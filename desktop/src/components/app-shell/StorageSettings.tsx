import { FolderOpen, HardDrive } from 'lucide-react';
import type { ReactElement } from 'react';
import { isTauri } from '../../host-adapter/tauri-detect';

async function pickStorageDirectory(): Promise<string | null> {
  if (!isTauri()) return null;

  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({
    directory: true,
    multiple: false,
    title: '选择 Trylo 会话与数据存储目录',
  });
  if (selected === null || Array.isArray(selected)) return null;
  return selected;
}

export function StorageSettings({
  value,
  onChange,
}: {
  readonly value: string | undefined;
  readonly onChange: (value: string) => void;
}): ReactElement {
  const current = value ?? '';
  const hasCustomPath = current.trim().length > 0;
  const nativePickerAvailable = isTauri();

  return (
    <fieldset className="settings-modal__group">
      <legend className="settings-modal__legend">
        <HardDrive size={15} aria-hidden="true" /> 数据与磁盘存储（Code 与 Work 共用）
      </legend>

      <div className="settings-modal__field">
        <label className="settings-modal__label" htmlFor="settings-trylo-home">
          会话与数据存储目录（TRYLO_HOME）
        </label>
        <div className="settings-modal__profiles-add">
          <input
            id="settings-trylo-home"
            type="text"
            autoComplete="off"
            spellCheck={false}
            className="settings-modal__input"
            aria-label="会话与数据存储目录"
            placeholder="留空则使用系统默认位置（~/.trylo），如 D:\\TryloData"
            value={current}
            onChange={(event) => onChange(event.target.value)}
          />
          {nativePickerAvailable ? (
            <button
              type="button"
              className="settings-modal__btn settings-modal__btn--ghost"
              onClick={() => {
                void pickStorageDirectory().then((dir) => {
                  if (dir !== null) onChange(dir);
                });
              }}
            >
              <FolderOpen size={14} aria-hidden="true" /> 选择目录
            </button>
          ) : null}
          <button
            type="button"
            className="settings-modal__btn settings-modal__btn--ghost"
            disabled={!hasCustomPath}
            onClick={() => onChange('')}
          >
            恢复默认
          </button>
        </div>
        <span className="settings-modal__hint">
          应用于 Code 与 Work 双方。设置非系统盘目录（如 D:\TryloData）后，新会话记录（sessions）、文件检查点（checkpoints）、排队日志与记忆均写入该目录，避免占满 C 盘；保存后自下一轮生效，请确保目标目录已保留或配置所需凭据。
        </span>
      </div>
    </fieldset>
  );
}
