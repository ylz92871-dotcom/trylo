import { useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent, RefObject } from 'react';
import type { Pixel, SurfacePoint, SurfaceSample } from './modelMeasurement';

export interface Measurement {
  readonly points: readonly SurfacePoint[];
  readonly snap: boolean;
  readonly miss: boolean;
  readonly editing?: 0 | 1;
}

type Gesture = Pixel & { id: number; slop: number };
type Pick = (sample: SurfaceSample, snap: boolean) => SurfacePoint | undefined;

const center: Pixel = { x: .5, y: .5 };

export function useModelMeasurement(mount: RefObject<HTMLDivElement>, version: number | null, pick: Pick) {
  const [measurement, setMeasurement] = useState<Measurement | null>(null);
  const [cursor, setCursor] = useState<Pixel>();
  const trigger = useRef<HTMLButtonElement>(null);
  const gesture = useRef<Gesture>();
  const active = measurement !== null;

  const cancelGesture = (): void => { gesture.current = undefined; };
  useLayoutEffect(() => {
    cancelGesture();
    setMeasurement(null);
    setCursor(undefined);
  }, [version]);

  useLayoutEffect(() => {
    if (active) mount.current?.focus({ preventScroll: true });
  }, [active, mount]);

  const exit = (): void => {
    cancelGesture();
    setMeasurement(null);
    setCursor(undefined);
    trigger.current?.focus({ preventScroll: true });
  };
  const toggle = (keyboard: boolean): void => {
    if (active) exit();
    else if (version !== null) {
      setMeasurement({ points: [], snap: true, miss: false });
      if (keyboard) setCursor(center);
    }
  };
  const escape = (event: KeyboardEvent): void => {
    if (active && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (measurement.editing !== undefined) {
        cancelGesture();
        setMeasurement({ ...measurement, editing: undefined, miss: false });
      } else exit();
    }
  };
  const clear = (): void => {
    cancelGesture();
    if (measurement) setMeasurement({ snap: measurement.snap, points: [], miss: false });
    mount.current?.focus({ preventScroll: true });
  };
  const toggleSnap = (): void => {
    if (measurement) setMeasurement({ ...measurement, snap: !measurement.snap });
    mount.current?.focus({ preventScroll: true });
  };
  const adjust = (index: 0 | 1): void => {
    if (!measurement?.points[index]) return;
    cancelGesture();
    const editing = measurement.editing === index ? undefined : index;
    setMeasurement({ ...measurement, editing, miss: false });
    mount.current?.focus({ preventScroll: true });
  };
  const select = (sample: SurfaceSample): void => {
    if (!measurement || version === null) return;
    const hit = pick(sample, measurement.snap);
    if (!hit) {
      setMeasurement({ ...measurement, miss: true });
      return;
    }
    const { points, editing, snap } = measurement;
    if (editing !== undefined) {
      const updated = points.map((point, i) => i === editing ? hit : point);
      setMeasurement({ points: updated, snap, miss: false });
    } else {
      setMeasurement({ points: points.length === 1 ? [...points, hit] : [hit], snap, miss: false });
    }
  };

  // OrbitControls owns pointer capture. Watch the full path, including drags
  // that return to the start, and abandon multi-touch and modified pans.
  const down = (event: PointerEvent<HTMLDivElement>): void => {
    cancelGesture();
    setCursor(undefined);
    if (!event.isPrimary || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    gesture.current = {
      id: event.pointerId, x: event.clientX, y: event.clientY, slop: event.pointerType === 'touch' ? 8 : 4,
    };
  };
  const isTap = (event: PointerEvent<HTMLDivElement>): boolean => {
    const start = gesture.current;
    return !!start && start.id === event.pointerId
      && Math.hypot(event.clientX - start.x, event.clientY - start.y) <= start.slop;
  };
  const move = (event: PointerEvent<HTMLDivElement>): void => {
    if (!isTap(event)) cancelGesture();
    // Do not let ordinary tap jitter rotate the model before the hit test.
    else event.stopPropagation();
  };
  const up = (event: PointerEvent<HTMLDivElement>): void => {
    const tap = isTap(event);
    cancelGesture();
    if (!tap || event.button !== 0) return;
    const { left, top, width, height } = event.currentTarget.getBoundingClientRect();
    select({ x: event.clientX - left, y: event.clientY - top, width, height });
  };

  const key = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const { width, height } = event.currentTarget.getBoundingClientRect();
    if (!width || !height) return;
    const aim = cursor ?? center;
    const step = event.shiftKey ? 1 : 8;
    const shift = (dx: number, dy: number): void => setCursor({
      x: Math.max(0, Math.min(1, aim.x + dx * step / width)),
      y: Math.max(0, Math.min(1, aim.y + dy * step / height)),
    });
    switch (event.key) {
      case 'ArrowLeft': shift(-1, 0); break;
      case 'ArrowRight': shift(1, 0); break;
      case 'ArrowUp': shift(0, -1); break;
      case 'ArrowDown': shift(0, 1); break;
      case 'Home': setCursor(center); break;
      case 'a': case 'A': if (!event.repeat) adjust(0); break;
      case 'b': case 'B': if (!event.repeat) adjust(1); break;
      case 'Backspace': case 'Delete': clear(); break;
      case 'Enter': case ' ':
        if (!event.repeat) {
          setCursor(aim);
          select({ x: width * aim.x, y: height * aim.y, width, height });
        }
        break;
      default: return;
    }
    cancelGesture();
    event.preventDefault();
    event.stopPropagation();
  };

  const handlers = active ? {
    tabIndex: 0, role: 'group', 'aria-label': '测距视口，方向键移动，按回车选点，按 Esc 退出',
    onKeyDown: key, onPointerDownCapture: down, onPointerMoveCapture: move, onPointerUpCapture: up,
    onWheelCapture: cancelGesture, onPointerCancel: cancelGesture, onLostPointerCapture: cancelGesture,
    onBlur: cancelGesture,
  } : {};
  return { measurement, cursor, handlers, trigger, toggle, clear, toggleSnap, adjust, escape };
}
