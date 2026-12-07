import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { connectBoard, createLab } from './console.mjs'
import { createSupply } from './supply.mjs'

export async function loadCase(dataDir = 'data') {
  const contract = JSON.parse(await readFile(`${dataDir}/contract.json`, 'utf8'))
  const shift = JSON.parse(await readFile(`${dataDir}/shift.json`, 'utf8'))
  const boardSpec = JSON.parse(await readFile(`${dataDir}/board.json`, 'utf8'))
  return { contract, shift, boardSpec }
}

export async function startBoard(dataDir = 'data') {
  const child = spawn(process.execPath, ['bench/board.mjs', '0', dataDir], { stdio: ['ignore', 'pipe', 'inherit'] })
  const stdout = createInterface({ input: child.stdout })
  const [line] = await once(stdout, 'line', { signal: AbortSignal.timeout(5000) })
  const { port } = JSON.parse(line)
  const client = await connectBoard(port)
  async function stop() {
    client.close()
    stdout.close()
    if (child.exitCode === null) {
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }
  }
  return { child, client, stop }
}

export function makeConfig(caseData, overrides = {}) {
  const contract = structuredClone(caseData.contract)
  if (overrides.costCalibration !== undefined) contract.energy.highPrecisionUnits = overrides.costCalibration
  if (overrides.costMonitor !== undefined) contract.energy.monitorUnits = overrides.costMonitor
  if (overrides.costSave !== undefined) contract.energy.saveUnits = overrides.costSave
  return {
    contract,
    shift: caseData.shift,
    data: overrides.data ?? 'data',
    energy: overrides.energy ?? 21, // 真实剩余能量(合成,落在估计区间内)
    capMv: overrides.capMv ?? contract.capacitor.mv,
    capacity: overrides.capacity ?? 30,
    seed: overrides.seed ?? 1,
    windowStart: overrides.windowStart ?? 64, // 新窗起始现场拍(班次记录止于 63)
    windowEnd: overrides.windowEnd ?? 74,
  }
}

function makeSupply(config) {
  return createSupply({
    energy: config.energy,
    capMv: config.capMv,
    capacity: config.capacity,
    errorMv: config.contract.capacitor.errorMv,
    seed: config.seed,
  })
}

// 阶段0:掉电恢复 —— 真实完成的任务、保持域中的部分、需从头取证的段
export async function runRecovery(caseData, overrides = {}) {
  const config = makeConfig(caseData, overrides)
  const { client, stop } = await startBoard(config.data)
  const lines = []
  const log = (...parts) => lines.push(parts.join(' '))
  try {
    await client.send('inspect')
    const lab = createLab({ client, supply: makeSupply(config), contract: config.contract, now: config.windowStart - 1, log })
    const { records, checkpoint } = await lab.recover()
    log(`板卡 boot=${client.boot()},保持域 ${config.contract.capacitor.holdBytes}B,Flash 64B;班次记录与板上真实状态对照:`)
    const taskEvents = new Map()
    for (const event of config.shift.events) {
      if (event.device === 'task') {
        if (!taskEvents.has(event.fields.id)) taskEvents.set(event.fields.id, [])
        taskEvents.get(event.fields.id).push(event)
      }
    }
    for (const [id, events] of taskEvents) {
      const last = events.at(-1)
      if (last.fields.complete === 1) {
        log(`  真实完成:任务${id}(f${last.at} 完成标记,研究者已领取低频记录)`)
      } else {
        log(`  需从头取证:任务${id}(f${last.at} 仅到 stage=${last.fields.stage},随后供电周期翻转 —— 已下发的起机不等于实际已完成)`)
      }
    }
    if (checkpoint) {
      log(`  保持域:任务${checkpoint.task} 第${checkpoint.round}轮 已采${checkpoint.samples} 累计${checkpoint.acc} 校验✓ → 独立已存的记录照常交付`)
    }
    log(`  Flash 交付记录:${records.length} 条`)
    return { lines, checkpoint, records }
  } finally {
    await stop()
  }
}

// 阶段1:实验员实际提交新的两类任务(两个安排共用同一段提交)
export function submitWindow(config) {
  const requests = config.shift.requests.filter(request => ['monitor', 'next'].includes(request.id))
  const energy = config.contract.energy
  const both = energy.highPrecisionUnits + energy.monitorUnits + energy.saveUnits
  const lines = [
    `新窗提交(f${config.windowStart} 起):${requests.map(request => `#${request.number} ${request.kind}`).join('、')}`,
    `能量:估计区间 [${energy.available.join(',')}] 单位,真实 ${config.energy}(合成);` +
      `高精度双参考需 ${energy.highPrecisionUnits},监测一轮+保存可继续状态需 ${energy.monitorUnits}+${energy.saveUnits},` +
      `两件合计 ${both} > 估计上限 ${energy.available[1]} → 同一窗内不可兼得`,
    `用户约束:高精度接受小段延期;低耗接受公开的有限时间缺口(续测截止 f${config.contract.wait.until})`,
  ]
  return { requests, lines }
}

// 推进到现场拍 tick;若板已因真实欠压掉电,先重新上电并按保持域恢复
async function idleTo(lab, tick, log) {
  if (!lab.state.powered) {
    await lab.repower()
    await lab.recover()
    log(`  f${lab.state.now} 真实欠压后重新上电:在办痕迹已失,按保持域证据待续`)
  }
  if (tick > lab.state.now) await lab.advanceField(tick - lab.state.now)
}

// 安排A:先低耗监测(一轮 + 保存可继续状态),高精度延期
async function arrangeMonitorFirst(lab, config, tasks, log) {
  const [monitor, precision] = tasks
  lab.submit(monitor)
  lab.submit(precision)
  log(`  f${lab.state.now} 调度:现能 ${lab.energyNow()} ≥ 监测门限 ${lab.gates.monitor} → 先监测;校准门限 ${lab.gates.calibration} 暂缓`)
  const first = await lab.monitorRound(monitor, 1, { stopAfterSamples: 2 })
  if (lab.state.powered && first.samples > 0) {
    await lab.saveCheckpoint(monitor, 1, { samples: first.samples, acc: first.acc })
  }
  await idleTo(lab, lab.state.now + 1, log)
  await lab.brownout('实验员注入欠压')
  const brownoutAt = lab.state.now
  await lab.repower()
  const { checkpoint } = await lab.recover()
  let round1Done = false
  if (checkpoint && checkpoint.task === monitor.number) {
    log(`  f${lab.state.now} 恢复:保持域检查点 任务${checkpoint.task} 第${checkpoint.round}轮 已采${checkpoint.samples} 校验✓ → 从保持域续测(普通域样本原件已失)`)
    const resumeAt = lab.state.now + 1
    const done = await lab.monitorRound(monitor, 1, { resume: checkpoint })
    round1Done = done.complete
    if (round1Done) {
      log(`  f${lab.state.now} 公开缺口声明:[f${brownoutAt}, f${resumeAt}],续测点 ≤ 截止 f${config.contract.wait.until} → 低耗用户接受`)
    } else {
      log(`  f${lab.state.now} 续测途中能量耗尽,第1轮仍未完成,保持域状态留待下次充能`)
    }
  } else {
    log(`  f${lab.state.now} 恢复:保持域无本任务检查点,第1轮只能重新办理`)
  }
  await idleTo(lab, lab.state.now, log)
  if (round1Done && lab.state.powered) await lab.saveCheckpoint(monitor, 2, { samples: 0, acc: 0 })
  await idleTo(lab, config.windowEnd, log)
  const waiting = lab.status(precision.number, 'calibration')
  if (waiting.awaiting) {
    log(`  f${lab.state.now} 高精度 #${precision.number} 未启动:需 ≥${waiting.awaiting.need},现 ${waiting.awaiting.have},按波形预计 f${waiting.awaiting.readyAt} 可启动(小段延期)`)
  }
}

// 安排B:先高精度双参考,低耗监测让路
async function arrangeCalibrationFirst(lab, config, tasks, log) {
  const [monitor, precision] = tasks
  lab.submit(precision)
  lab.submit(monitor)
  log(`  f${lab.state.now} 调度:校准门限 ${lab.gates.calibration}(现能 ${lab.energyNow()})→ 先高精度双参考`)
  let attempt = 0
  let done = false
  while (!done && lab.state.now < config.windowEnd) {
    attempt += 1
    while (lab.state.now < config.windowEnd && lab.energyNow() < lab.gates.calibration) {
      await idleTo(lab, lab.state.now + 1, log)
    }
    if (lab.energyNow() < lab.gates.calibration) break
    if (attempt > 1) log(`  f${lab.state.now} 能量回到门限 ${lab.gates.calibration}(现 ${lab.energyNow()})→ 从头重新取证`)
    const result = await lab.calibration(precision, {
      afterRef: async index => {
        if (attempt === 1 && index === 0) {
          await lab.advanceField(1)
          await lab.brownout('实验员注入欠压')
          await lab.repower()
          await lab.recover()
          log(`  f${lab.state.now} 恢复:保持域是已交付的独立记录,校准首次参考随普通域丢失 → 该段需从头取证`)
        }
      },
    })
    done = result.complete
  }
  await idleTo(lab, config.windowEnd, log)
  const waiting = lab.status(monitor.number, 'monitor')
  if (waiting.awaiting) {
    log(`  f${lab.state.now} 低耗监测 #${monitor.number} 未执行:需 ≥${waiting.awaiting.need},现 ${waiting.awaiting.have},按波形预计 f${waiting.awaiting.readyAt}`)
  }
}

// 运行一个安排:独立板卡进程,窗口结束后按真实寄存与保留记录办理续测
export async function runArrangement(name, caseData, overrides = {}) {
  const config = makeConfig(caseData, overrides)
  const { client, stop } = await startBoard(config.data)
  const lines = []
  const log = (...parts) => lines.push(parts.join(' '))
  try {
    await client.send('inspect')
    const lab = createLab({ client, supply: makeSupply(config), contract: config.contract, now: config.windowStart - 1, log })
    const { requests } = submitWindow(config)
    const tasks = requests.map(request => ({ number: request.number, kind: request.kind }))
    const monitor = tasks.find(task => task.kind === 'monitor')
    const precision = tasks.find(task => task.kind === 'calibration')
    const { checkpoint } = await lab.recover()
    log(`  f${lab.state.now} 起始恢复:boot=${client.boot()},保持域任务${checkpoint?.task ?? '无'}(独立已存,照常交付),Flash 记录 0 条`)
    if (name === 'A') {
      await arrangeMonitorFirst(lab, config, [monitor, precision], log)
    } else {
      await arrangeCalibrationFirst(lab, config, [monitor, precision], log)
    }
    // 续测办理:相同的后续测量请求,按真实寄存与保留记录给出实际状态
    const followUps = requests.map(request => ({
      id: request.id,
      number: request.number,
      kind: request.kind,
      ...lab.status(request.number, request.kind),
    }))
    const wear = (await client.send('inspect')).wear
    return {
      name,
      lines,
      followUps,
      trace: lab.state.trace,
      events: lab.state.events,
      records: lab.state.records,
      checkpoint: lab.state.checkpoint,
      energyEnd: lab.energyNow(),
      wear,
      config,
    }
  } finally {
    await stop()
  }
}
