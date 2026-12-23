import { afterEach, expect, it, vi } from 'vitest';
import { audition, cutTime, editList, projectForVideo, projectRanges, sourcePath } from './video-cut-list';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('never appends comments to the editable JSON or extends a final fraction of a frame', () => {
  const end = 8.866666666;
  const result = JSON.parse(editList('a.mp4', [{ start: 1.27, end, note: '保留片尾' }]));
  expect(result.clips[0].duration + 1.27).toBeLessThanOrEqual(end);
  expect(result.clips[0].duration + 1.27).toBeCloseTo(end, 5);
  expect(cutTime(3620.3)).toBe('01:00:20.300');
  expect(sourcePath('D:/else/file.mp4', 'D:/project')).toBeUndefined();
  expect(sourcePath('../other.mp4')).toBeUndefined();
});

it('keeps portrait dimensions and links only a matching edit receipt to its source project', () => {
  const dir = '.trylo/out/media/精剪.edit/';
  const path = dir + '精剪.mp4';
  const project = projectForVideo(path);
  expect(project).toBe(dir + 'project.json');
  expect(projectForVideo(dir + '原片.mp4')).toBeUndefined();
  expect(projectForVideo('精剪.mp4')).toBeUndefined();
  const segments = [{ start: 1.25, end: 5.4, note: '文字' }];
  const video = document.createElement('video');
  Object.defineProperties(video, { videoWidth: { value: 720 }, videoHeight: { value: 1280 } });
  expect(JSON.parse(editList(path, segments, video))).toMatchObject({ width: 720, height: 1280 });
  expect(JSON.parse(projectRanges(project!, segments))).toEqual({
    path: dir + 'project.json', ranges: [{ start: 1.25, duration: 4.15 }],
  });
});

it('plays the selected order, releases native loop and ignores stale ticks after stopping', () => {
  let tick = () => {};
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => { tick = callback; return 1; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const video = document.createElement('video');
  video.loop = true;
  vi.spyOn(video, 'play').mockResolvedValue();
  vi.spyOn(video, 'pause').mockImplementation(() => {});
  const next = vi.fn(), done = vi.fn();
  const stop = audition(video, [{ start: 4, end: 5, note: '' }, { start: 1, end: 2, note: '' }], next, done);
  expect(video.currentTime).toBe(4);
  expect(video.loop).toBe(false);
  video.currentTime = 5; tick();
  expect(video.currentTime).toBe(1);
  video.currentTime = 2; tick(); tick();
  stop();
  expect(video.loop).toBe(true);
  expect(next.mock.calls).toEqual([[0], [1]]);
  expect(done.mock.calls).toEqual([[false]]);
});
