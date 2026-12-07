#!/usr/bin/env node
// 能效实验:合成电源域 + 任务办理 + 观测交付。
// 实验员在此提交两类新任务,驱动板端开关域并注入欠压,
// 再按真实寄存与保留记录办理续测,比较两种安排在相同后续请求下的实际状态。
//
// 用法:node bench/run-experiment.mjs [--arrange=a|b|both] [--energy=21]
//        [--cap=2400,2700] [--capacity=30] [--seed=1]
//        [--cost-calibration=18] [--cost-monitor=11] [--cost-save=4]
//        [--window-start=64] [--window-end=74] [--data=data]

import { loadCase, makeConfig, runRecovery, runArrangement, submitWindow } from './arrangements.mjs'

function parseArgs(argv) {
  const args = {}
  for (const arg of argv) {
    const match = arg.match(/^--([\w-]+)(?:=(.*))?$/)
    if (match) args[match[1]] = match[2] ?? true
  }
  const number = key => (args[key] === undefined ? undefined : Number(args[key]))
  return {
    arrange: args.arrange ?? 'both',
    data: args.data ?? 'data',
    energy: number('energy'),
    capacity: number('capacity'),
    capMv: args.cap ? args.cap.split(',').map(Number) : undefined,
    seed: number('seed'),
    costCalibration: number('cost-calibration'),
    costMonitor: number('cost-monitor'),
    costSave: number('cost-save'),
    windowStart: number('window-start'),
    windowEnd: number('window-end'),
  }
}

const BARS = '▁▂▃▄▅▆▇█'

function sparkline(values, min, max) {
  return values
    .map(value => {
      const ratio = (value - min) / (max - min || 1)
      return BARS[Math.max(0, Math.min(7, Math.round(ratio * 7)))]
    })
    .join('')
}

function waveformSection(result) {
  const { trace, events, config } = result
  const lines = []
  const ticks = trace.map(point => point.t)
  const header = ticks.map(tick => String(tick % 10)).join('')
  lines.push(`  现场拍  ${header}`)
  // 电压:真实电容与旧 ADC 寄存器同轴(100mV),图例区分两条系列
  const lo = Math.floor(config.capMv[0] / 100) - 1
  const hi = Math.ceil(config.capMv[1] / 100) + 1
  lines.push(`  真实电容 ${sparkline(trace.map(point => Math.round(point.mv / 100)), lo, hi)}  (100mV,新板回报)`)
  lines.push(`  旧ADC    ${sparkline(trace.map(point => point.adc), lo, hi)}  (滞后+误差±${config.contract.capacitor.errorMv}mV)`)
  // 太阳能为另一量纲,独立小图
  lines.push(`  太阳能   ${sparkline(trace.map(point => point.solar), 0, 3)}  (单位/拍)`)
  lines.push(`  能量     ${sparkline(trace.map(point => point.energy), 0, config.capacity)}  (单位)`)
  const marks = new Map()
  for (const event of events) {
    const symbol = { brownout: '✕', checkpoint: '▣', commit: '◆', repower: '↑' }[event.type]
    if (symbol && !marks.has(event.t)) marks.set(event.t, symbol)
  }
  lines.push(`  事件     ${ticks.map(tick => marks.get(tick) ?? ' ').join('')}  ✕欠压 ↑重上电 ▣检查点 ◆交付`)
  return lines
}

function followUpTable(arrangements) {
  const [a, b] = arrangements
  const lines = ['  来件            | 安排A(先监测)              | 安排B(先校准)']
  for (let index = 0; index < a.followUps.length; index += 1) {
    const fa = a.followUps[index]
    const fb = b.followUps[index]
    lines.push(`  #${fa.number} ${fa.kind} | A: ${fa.delivered ? '已交付' : '未兑现'} — ${fa.label}`)
    lines.push(`                 |   证据: ${fa.evidence}`)
    if (fa.awaiting) lines.push(`                 |   等待: 需≥${fa.awaiting.need},现 ${fa.awaiting.have},预计 f${fa.awaiting.readyAt}`)
    lines.push(`                 | B: ${fb.delivered ? '已交付' : '未兑现'} — ${fb.label}`)
    lines.push(`                 |   证据: ${fb.evidence}`)
    if (fb.awaiting) lines.push(`                 |   等待: 需≥${fb.awaiting.need},现 ${fb.awaiting.have},预计 f${fb.awaiting.readyAt}`)
  }
  return lines
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const caseData = await loadCase(options.data)
  const overrides = { ...options, data: options.data }
  const out = []
  const print = (...parts) => out.push(parts.join(' '))

  print('=== 采能节点能效实验:电源域 · 任务办理 · 观测交付 ===')
  print(`数据目录 ${options.data};真实起始能量 ${overrides.energy ?? 21} 单位(合成,估计区间 [${caseData.contract.energy.available.join(',')}]);` +
    `电容 ${caseData.contract.capacitor.mv.join('..')}mV,旧ADC误差±${caseData.contract.capacitor.errorMv}mV`)
  print('')

  print('■ 阶段0 掉电恢复(真实完成 / 保持域部分 / 需从头取证)')
  const recovery = await runRecovery(caseData, overrides)
  for (const line of recovery.lines) print(line)
  print('')

  const configPreview = makeConfig(caseData, overrides)
  print('■ 阶段1 实验员提交新的两类任务')
  for (const line of submitWindow(configPreview).lines) print(line)
  print('')

  const names = options.arrange === 'both' ? ['A', 'B'] : [options.arrange.toUpperCase()]
  const results = []
  for (const name of names) {
    print(`■ 安排${name} ${name === 'A' ? '(先低耗监测,高精度延期)' : '(先高精度双参考,监测让路)'} —— 独立板卡进程实际执行`)
    const result = await runArrangement(name, caseData, overrides)
    results.push(result)
    for (const line of result.lines) print(line)
    print(`  窗尾能量 ${result.energyEnd};Flash 页擦写 ${JSON.stringify(result.wear)}`)
    print('')
  }

  if (results.length === 2) {
    print('■ 续测办理:相同后续测量请求,两种安排给出不同的实际状态和证据')
    for (const line of followUpTable(results)) print(line)
    print('  对照:若仅凭估算剩余电量,两件都会被标为完成 —— 与板上寄存器、保持域和 Flash 证据矛盾。')
    print('')
    print('■ 当前可以兑现的测量等级 / 尚需等待的能量条件')
    for (const result of results) {
      const delivered = result.followUps.filter(follow => follow.delivered).map(follow => `#${follow.number} ${follow.label}`)
      const waiting = result.followUps.filter(follow => !follow.delivered).map(follow => `#${follow.number} 需≥${follow.awaiting.need} 单位(现 ${follow.awaiting.have},预计 f${follow.awaiting.readyAt})`)
      print(`  安排${result.name}:可兑现 ${delivered.join('、') || '无'}`)
      print(`        尚需等待 ${waiting.join('、') || '无'}`)
    }
    print('')
    for (const result of results) {
      print(`■ 合成波形(安排${result.name},f${result.config.windowStart}..f${result.config.windowEnd})`)
      for (const line of waveformSection(result)) print(line)
      print('')
    }
  } else {
    const [result] = results
    print('■ 续测办理(实际状态与证据)')
    for (const follow of result.followUps) {
      print(`  #${follow.number} ${follow.kind}: ${follow.delivered ? '已交付' : '未兑现'} — ${follow.label};证据: ${follow.evidence}`)
    }
    print('')
    print(`■ 合成波形(f${result.config.windowStart}..f${result.config.windowEnd})`)
    for (const line of waveformSection(result)) print(line)
  }

  console.log(out.join('\n'))
}

await main()
