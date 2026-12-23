import { useEffect, useState } from 'react'
import { Pause, Play, RotateCcw } from 'lucide-react'
import type { ArmPreviewData } from './arm-preview-data'
import { ArmDrawing } from './arm-preview-drawing'
import { type Pair, formatMeasure, forward, interpolatedPose, jointRanges } from './arm-preview-geometry'

const axes = ['肩', '肘'] as const
const zero: Pair = [0, 0]

function JointSliders({ pose, change }: { pose: Pair; change: (pose: Pair) => void }) {
  return (
    <div className="physical-arm__adjust">
      {axes.map((axis, i) => (
        <label className="physical-arm__line" key={axis}>
          {axis}关节
          <input aria-label={axis + '关节角度'} type="range" value={pose[i]}
            min={jointRanges[i]![0]} max={jointRanges[i]![1]}
            onChange={e => change(i ? [pose[0], e.target.valueAsNumber] : [e.target.valueAsNumber, pose[1]])} />
          <span>{pose[i]}°</span>
        </label>
      ))}
      <button type="button" onClick={() => change(zero)}>
        <RotateCcw size={13} aria-hidden />恢复零位
      </button>
    </div>
  )
}

function PeakLoads({ data, seek }: { data: ArmPreviewData; seek: (position: number) => void }) {
  const { motion, staticPeaks } = data
  const peaks = motion?.peaks ?? staticPeaks
  if (!peaks) return null
  return (
    <div className="physical-arm__peaks">
      <strong>{motion ? '采样峰值力矩' : '静态重力矩峰值'} · N·m</strong>
      {axes.map((axis, i) => {
        const time = motion?.times[i]
        const margin = motion?.margins?.[i]
        return (
          <div className="physical-arm__line" key={axis}>
            <span>{axis}关节</span>
            <b>{formatMeasure(peaks[i]!, 3)}</b>
            {margin !== undefined && (
              <span className={margin < 0 ? 'physical-arm__issue' : ''}>
                {margin < 0 ? '超限 ' : '余量 '}{formatMeasure(Math.abs(margin), 3)}
              </span>
            )}
            {motion && time !== undefined && (
              <button type="button" aria-label={'查看' + axis + '关节峰值时刻'}
                onClick={() => seek(time / motion.segment)}>{formatMeasure(time, 4)} s</button>
            )}
          </div>
        )
      })}
    </div>
  )
}

export function ArmPreview({ data }: { data: ArmPreviewData }) {
  const { frames, motion } = data
  const model = data.kind === 'arm_mjcf'
  const [manual, setManual] = useState<Pair>(zero)
  const [envelope, setEnvelope] = useState(data.rejected > 0)
  const [position, setPosition] = useState(0)
  const [playing, setPlaying] = useState(false)
  const end = frames.length - 1
  const current = Math.min(position, end)
  const index = Math.floor(current)
  const frame = frames[index]!
  const pose = model ? manual : interpolatedPose(frames, current)
  const tip = pose ? forward(data, pose).tip : frame.target
  const point = tip.map(n => Math.abs(n) < (data.upperMm + data.forearmMm) * 1e-12 ? '0' : formatMeasure(n))
  const time = motion ? formatMeasure(current * motion.segment, 4) + ' s' : ''
  const segment = motion?.segment

  // One continuous clock for the reported quintic trajectory. Scrubbing
  // stops playback and the side panel owns the animation lifetime.
  useEffect(() => {
    if (!playing || !segment) return
    let previous = performance.now()
    let handle: number
    const interval = segment * 1000
    function tick(now: number) {
      const distance = Math.max(0, now - previous) / interval
      previous = now
      setPosition(value => Math.min(end, value + distance))
      handle = requestAnimationFrame(tick)
    }
    handle = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(handle)
  }, [playing, segment, end])

  useEffect(() => {
    if (current === end) setPlaying(false)
  }, [current, end])

  function seek(value: number) {
    setPlaying(false)
    setPosition(Math.max(0, Math.min(end, value)))
  }

  const label = model ? '被动模型' : motion ? '五次插值轨迹' : '逐点可达性'
  const note = model
    ? '按建模参数调整几何姿态，未运行仿真。'
    : motion
      ? '理想刚体逆动力学估算，未考虑摩擦和碰撞。'
      : data.rejected
        ? '可达点按几何反解展示。部分目标不可达，未计算运动载荷。'
        : '仅检查目标点与静态重力矩，未验证点间路径。'
  return (
    <section className="physical-arm" aria-label="机械臂几何预览">
      <div className="physical-arm__meta">
        <span>上臂 <b>{data.upperMm}</b> mm</span>
        <span>前臂 <b>{data.forearmMm}</b> mm</span>
        <span>负载 <b>{data.payloadG}</b> g</span>
      </div>
      <div className="physical-arm__sheet">
        <div className="physical-arm__line">
          <strong>{label}</strong>
          {!model && !motion && <span>可达 {frames.length - data.rejected} / {frames.length}</span>}
          <button type="button" aria-pressed={envelope} onClick={() => setEnvelope(value => !value)}>
            可达域
          </button>
        </div>
        <ArmDrawing data={data} index={index} pose={pose} envelope={envelope} />
        <div className="physical-arm__coords">
          <span aria-label={pose ? '末端坐标' : '目标坐标'}>
            {pose ? '末端' : '目标'} X {point[0]} · Z {point[1]} mm
          </span>
          {pose && !model && <span>肩 {formatMeasure(pose[0])}° · 肘 {formatMeasure(pose[1])}°</span>}
        </div>
      </div>
      {frame.issue && <div className="physical-arm__issue">{frame.issue}</div>}
      {model && <JointSliders pose={manual} change={setManual} />}
      {motion && (
        <div className="physical-arm__line physical-arm__timeline">
          <button type="button" aria-label={playing ? '暂停轨迹' : '播放轨迹'} onClick={() => {
            if (current === end) setPosition(0)
            setPlaying(!playing)
          }}>
            {playing ? <Pause size={15} /> : <Play size={15} />}
          </button>
          <input type="range" aria-label="轨迹时间" aria-valuetext={time} min={0} max={end}
            step={0.005} value={current} onChange={e => seek(e.target.valueAsNumber)} />
          <span>{time} / {formatMeasure(end * motion.segment, 4)} s</span>
        </div>
      )}
      {!model && frames.length > 1 && (
        <div className="physical-arm__frames" aria-label="关键姿态">
          {frames.map((item, i) => (
            <button key={i} type="button" aria-label={'查看第 ' + (i + 1) + ' 帧'}
              aria-pressed={i === index} data-failed={!!item.issue}
              title={item.issue || 'X ' + formatMeasure(item.target[0]) + ' · Z ' + formatMeasure(item.target[1]) + ' mm'}
              onClick={() => seek(i)}>{i + 1}{item.issue && ' ×'}</button>
          ))}
        </div>
      )}
      <PeakLoads data={data} seek={seek} />
      <p>{note}</p>
    </section>
  )
}
