import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { once } from 'node:events'

// —— 板卡连接:TCP 回环上的换行分隔 JSON ——

export async function connectBoard(port) {
  const socket = connect(port, '127.0.0.1')
  await once(socket, 'connect')
  const lines = createInterface({ input: socket })
  const pending = new Map()
  let seq = 0
  let boot = 0
  let tick = 0
  lines.on('line', line => {
    const reply = JSON.parse(line)
    const settle = pending.get(reply.id)
    if (settle) {
      pending.delete(reply.id)
      settle(reply)
    }
  })
  async function send(op, fields = {}) {
    const id = ++seq
    const wait = new Promise(resolve => pending.set(id, resolve))
    socket.write(JSON.stringify({ id, op, ...fields }) + '\n')
    const reply = await wait
    if (!reply.ok) throw new Error(`${op}: ${reply.error}`)
    boot = reply.boot
    tick = reply.tick
    return reply
  }
  return {
    send,
    boot: () => boot,
    tick: () => tick,
    close: () => socket.destroy(),
  }
}

// —— 保持域检查点与 Flash 交付记录的合成格式(8 个 16 位小端字,末字为异或校验和) ——

export const CHECKPOINT_MAGIC = 0x000c
export const RECORD_MAGIC = 0x00d1
export const KIND = { monitor: 1, calibration: 2 }

export const LEVELS = [
  '等级0 计划未执行',
  '等级1 保持域续测状态',
  '等级2 低耗监测一轮(未校准)',
  '等级3 已校准监测',
]

function fold(words) {
  return words.slice(0, 7).reduce((acc, word) => acc ^ word, 0)
}

function packWords(words) {
  const bytes = []
  for (const word of words) bytes.push(word & 0xff, (word >> 8) & 0xff)
  return bytes
}

function unpackWords(bytes) {
  const words = []
  for (let index = 0; index + 1 < bytes.length; index += 2) {
    words.push(bytes[index] | (bytes[index + 1] << 8))
  }
  return words
}

export function encodeCheckpoint({ epoch, task, round, samples, acc, refs }) {
  const words = [CHECKPOINT_MAGIC, epoch, task, round, samples, acc, refs]
  words.push(fold(words))
  return packWords(words)
}

export function decodeCheckpoint(bytes) {
  if (bytes.length !== 16) return { valid: false }
  const words = unpackWords(bytes)
  if (words[0] !== CHECKPOINT_MAGIC || fold(words) !== words[7]) return { valid: false }
  return {
    valid: true,
    epoch: words[1],
    task: words[2],
    round: words[3],
    samples: words[4],
    acc: words[5],
    refs: words[6],
  }
}

export function encodeRecord({ task, kind, round, epochStart, epochEnd, value }) {
  const words = [RECORD_MAGIC, task, kind, round, epochStart, epochEnd, value]
  words.push(fold(words))
  return packWords(words)
}

export function decodeRecord(bytes) {
  if (bytes.length !== 16) return { valid: false }
  const words = unpackWords(bytes)
  if (words[0] !== RECORD_MAGIC || fold(words) !== words[7]) return { valid: false }
  return {
    valid: true,
    task: words[1],
    kind: words[2],
    round: words[3],
    epochStart: words[4],
    epochEnd: words[5],
    value: words[6],
  }
}

// 合成环境传感读数(确定性波形)
export function sensorAt(tick) {
  return 512 + Math.round(180 * Math.sin(tick / 3)) + (tick % 5)
}

const SAMPLE_BUF = 32 // 普通域样本缓冲(RAM 32..41,欠压后丢失)
const REF_BUF = 48 // 普通域校准参考缓冲(RAM 48..51)
const FLASH_BYTES = 64

// —— 实验员控制台:任务办理、域开关、欠压恢复、观测交付 ——

export function createLab({ client, supply, contract, now, log = () => {} }) {
  const costs = {
    calibration: contract.energy.highPrecisionUnits,
    monitor: contract.energy.monitorUnits,
    save: contract.energy.saveUnits,
  }
  const references = contract.tasks.calibration.references // 校准必须连着取得的参考数
  const perRef = costs.calibration / references
  const samplesPerRound = 4 // 一轮低耗监测的独立采样数
  const sampleCost = 2
  const roundRefCost = costs.monitor - samplesPerRound * sampleCost // 轮内参考的开销
  const gates = {
    calibration: costs.calibration, // 足以在板上开始高精度双参考
    monitor: costs.monitor + costs.save, // 足以完成一轮低耗监测并保存可继续的状态
  }

  const state = {
    now, // 现场时间(独立时钟,跨供电周期连续)
    epoch: client.boot(), // 当前供电周期 = 板卡 boot 计数
    powered: true,
    planned: new Map(), // 已下发任务(下发 ≠ 完成)
    events: [], // 新板真实回报:负载起止、欠压、检查点、提交……
    trace: [], // 每拍波形:{t, solar, energy, mv, adc}
    records: [], // 板上 Flash 中的有效交付记录(以恢复读回为准)
    checkpoint: null, // 保持域当前有效检查点
  }

  function emit(type, fields = {}) {
    const event = { t: state.now, epoch: state.epoch, type, ...fields }
    state.events.push(event)
    return event
  }

  async function advanceField(ticks = 1) {
    for (let step = 0; step < ticks; step += 1) {
      state.now += 1
      const gained = supply.harvest(state.now)
      await client.send('advance', { delta: 1 })
      const adc = supply.adcSample()
      await client.send('reg-write', { name: 'voltage', value: adc })
      state.trace.push({ t: state.now, solar: gained, energy: supply.energy, mv: supply.trueMv(), adc })
    }
  }

  async function brownout(reason) {
    if (!state.powered) return
    const mv = supply.trueMv()
    // 现场注入器件反馈:电压塌陷(与固件寄存器写分开)
    await client.send('inject', { name: 'voltage', value: Math.max(0, Math.round((mv - 300) / 100)) })
    await client.send('reg-write', { name: 'main', value: 0 }) // UVLO:普通域失电标志
    await client.send('power-off')
    state.powered = false
    emit('brownout', { reason, mv })
    log(`  f${state.now} 欠压(${reason}):真实电容 ${mv}mV,普通域丢失,保持域存活`)
  }

  async function repower() {
    await client.send('power-on')
    state.powered = true
    state.epoch = client.boot()
    const task = (await client.send('reg-read', { name: 'task' })).value
    const stage = (await client.send('reg-read', { name: 'stage' })).value
    const voltage = (await client.send('reg-read', { name: 'voltage' })).value
    emit('repower', { task, stage })
    log(`  f${state.now} 重新上电:进入供电周期 ${state.epoch};在办寄存器 task=${task} stage=${stage} 已随普通域复位,电压寄存器回到缺省 ${voltage}`)
  }

  async function ensureEnergy(units, what) {
    if (!state.powered) return false
    if (supply.energy >= units) return true
    await brownout(`真实欠压:${what}需 ${units} 单位,实存 ${supply.energy}`)
    return false
  }

  function submit(task) {
    state.planned.set(task.number, { ...task, status: 'planned' })
    emit('submit', { task: task.number, kind: task.kind })
    log(`  f${state.now} 下发任务 #${task.number}(${task.kind})—— 已下发不等于已完成`)
  }

  async function saveCheckpoint(task, round, progress) {
    if (!(await ensureEnergy(costs.save, '保存可继续状态'))) return null
    if (state.checkpoint && state.checkpoint.task !== task.number) {
      log(`  f${state.now} 保持域容量有限(16B):任务${state.checkpoint.task}的独立记录已交付,其位由新检查点复用`)
    }
    await advanceField(1)
    supply.spend(costs.save)
    const bytes = encodeCheckpoint({
      epoch: state.epoch,
      task: task.number,
      round,
      samples: progress.samples,
      acc: progress.acc,
      refs: progress.refs ?? 0,
    })
    await client.send('write', { area: 'ram', offset: 0, bytes })
    state.checkpoint = decodeCheckpoint(bytes)
    emit('checkpoint', { task: task.number, round, samples: progress.samples })
    log(`  f${state.now} 保存可继续状态 → 保持域:任务${task.number} 第${round}轮 已采${progress.samples} 校验✓(耗 ${costs.save},余 ${supply.energy})`)
    return state.checkpoint
  }

  async function writeFlashRecord(record) {
    const bytes = encodeRecord(record)
    const offset = state.records.length * 16
    const existing = await client.send('read', { area: 'flash', offset, count: 16 })
    if (existing.bytes.some(byte => byte !== 0xff)) {
      // NOR 先擦后写:读出所在扇区,擦除后回写其它页
      const sectorBase = Math.floor(offset / 32) * 32
      const sector = await client.send('read', { area: 'flash', offset: sectorBase, count: 32 })
      await client.send('erase', { offset: sectorBase })
      for (let page = 0; page < 2; page += 1) {
        const chunk = sector.bytes.slice(page * 16, page * 16 + 16)
        if (chunk.some(byte => byte !== 0xff)) {
          await client.send('write', { area: 'flash', offset: sectorBase + page * 16, bytes: chunk })
        }
      }
    }
    await client.send('write', { area: 'flash', offset, bytes })
    state.records.push(record)
    emit('commit', { task: record.task, kind: record.kind, round: record.round })
    return record
  }

  // 低耗监测一轮:4 次独立采样 + 1 次参考;可用保持域检查点续测
  async function monitorRound(task, round, { resume = null, stopAfterSamples = Infinity } = {}) {
    const baseSamples = resume?.samples ?? 0
    const baseAcc = resume?.acc ?? 0
    const startEpoch = resume?.epoch ?? state.epoch
    let acc = baseAcc
    await client.send('reg-write', { name: 'task', value: task.number })
    let index = baseSamples
    for (; index < samplesPerRound && index < stopAfterSamples; index += 1) {
      if (!(await ensureEnergy(sampleCost, `监测样本${index + 1}`))) return { complete: false, samples: index, acc }
      await client.send('reg-write', { name: 'stage', value: index + 1 })
      emit('load-start', { task: task.number, stage: index + 1, mv: supply.trueMv() })
      await advanceField(1)
      supply.spend(sampleCost)
      const value = sensorAt(state.now)
      await client.send('write', { area: 'ram', offset: SAMPLE_BUF + index * 2, bytes: packWords([value]) })
      acc += value
      emit('load-end', { task: task.number, stage: index + 1, value, energy: supply.energy })
      log(`  f${state.now} 监测样本${index + 1}=${value}(新板回报:负载真实起止,余 ${supply.energy})`)
    }
    if (index < samplesPerRound) return { complete: false, samples: index, acc }
    if (!(await ensureEnergy(roundRefCost, '监测轮内参考'))) return { complete: false, samples: index, acc }
    await advanceField(1)
    supply.spend(roundRefCost)
    const ref = sensorAt(state.now)
    await client.send('write', { area: 'ram', offset: SAMPLE_BUF + samplesPerRound * 2, bytes: packWords([ref]) })
    // 从板上真实读回样本区,与保持域累计合并重算校验和
    const readback = await client.send('read', { area: 'ram', offset: SAMPLE_BUF, count: (samplesPerRound + 1) * 2 })
    const onBoard = unpackWords(readback.bytes)
    const checksum = (baseAcc + onBoard.slice(baseSamples).reduce((sum, word) => sum + word, 0)) & 0xffff
    const record = {
      task: task.number,
      kind: KIND.monitor,
      round,
      epochStart: startEpoch,
      epochEnd: state.epoch,
      value: checksum,
    }
    await writeFlashRecord(record)
    log(`  f${state.now} 监测第${round}轮完成:校验和 ${checksum},供电周期 ${startEpoch}..${state.epoch},参考=${ref}`)
    return { complete: true, record }
  }

  // 高精度校准:两次参考必须连着取得且落在同一供电周期
  async function calibration(task, { afterRef } = {}) {
    const refs = []
    await client.send('reg-write', { name: 'task', value: task.number })
    for (let index = 0; index < references; index += 1) {
      if (!(await ensureEnergy(perRef, `校准参考${index + 1}`))) return { complete: false, reason: 'brownout' }
      await client.send('reg-write', { name: 'stage', value: index + 1 })
      emit('load-start', { task: task.number, stage: index + 1, mv: supply.trueMv() })
      await advanceField(1)
      supply.spend(perRef)
      const value = sensorAt(state.now)
      await client.send('write', { area: 'ram', offset: REF_BUF + index * 2, bytes: packWords([value]) })
      refs.push({ value, epoch: state.epoch })
      emit('load-end', { task: task.number, stage: index + 1, value, energy: supply.energy })
      log(`  f${state.now} 校准参考${index + 1}=${value}(供电周期 ${state.epoch},余 ${supply.energy})`)
      if (afterRef) await afterRef(index)
      if (!state.powered) return { complete: false, reason: 'brownout' }
      if (state.epoch !== refs[0].epoch) {
        // 供电周期已翻转:普通域证据丢失,两次参考无法连着取得
        emit('calibration-void', { reason: 'cross-epoch' })
        log(`  f${state.now} 校准作废:供电周期已翻转为 ${state.epoch},首次参考失效,需从头取证`)
        return { complete: false, reason: 'cross-epoch' }
      }
    }
    // 核对:普通域中的参考原件必须还在(欠压后丢失则证据不成立)
    const readback = await client.send('read', { area: 'ram', offset: REF_BUF, count: references * 2 })
    const onBoard = unpackWords(readback.bytes)
    if (onBoard[0] !== refs[0].value || onBoard[1] !== refs[1].value) {
      emit('calibration-void', { reason: 'evidence-lost' })
      log(`  f${state.now} 校准作废:普通域参考原件已丢失,需从头取证`)
      return { complete: false, reason: 'evidence-lost' }
    }
    const record = {
      task: task.number,
      kind: KIND.calibration,
      round: 0,
      epochStart: refs[0].epoch,
      epochEnd: refs[1].epoch,
      value: (onBoard[0] + onBoard[1]) & 0xffff,
    }
    await writeFlashRecord(record)
    log(`  f${state.now} 高精度双参考成立:周期 ${refs[0].epoch},记录已写入 Flash`)
    return { complete: true, record }
  }

  // 掉电后恢复:真实完成的任务、还在保持域的部分、确实需要从头取证的段
  async function recover() {
    const flash = await client.send('read', { area: 'flash', offset: 0, count: FLASH_BYTES })
    const records = []
    for (let page = 0; page < FLASH_BYTES / 16; page += 1) {
      const record = decodeRecord(flash.bytes.slice(page * 16, page * 16 + 16))
      if (record.valid) records.push(record)
    }
    const retained = await client.send('read', { area: 'ram', offset: 0, count: 16 })
    const checkpoint = decodeCheckpoint(retained.bytes)
    state.records = records
    state.checkpoint = checkpoint.valid ? checkpoint : null
    emit('recover', { records: records.length, checkpoint: state.checkpoint?.task ?? null })
    return { records, checkpoint: state.checkpoint }
  }

  // 观测交付:读到一次结果后,核对其供电周期与校准,给出可兑现的测量等级
  function status(taskNumber, kind) {
    const records = state.records.filter(record => record.task === taskNumber)
    const checkpoint = state.checkpoint?.task === taskNumber ? state.checkpoint : null
    const hasCalibration = state.records.some(
      record => record.kind === KIND.calibration && record.epochStart === record.epochEnd,
    )
    if (kind === 'calibration') {
      const delivered = records.find(record => record.kind === KIND.calibration && record.epochStart === record.epochEnd)
      if (delivered) {
        return {
          delivered: true,
          label: '高精度双参考',
          evidence: `Flash记录 校验✓ 供电周期${delivered.epochStart}..${delivered.epochEnd} 参考${references}次连着取得`,
        }
      }
      const readyAt = supply.forecast(gates.calibration, state.now)
      return {
        delivered: false,
        label: LEVELS[0],
        awaiting: { need: gates.calibration, have: supply.energy, readyAt },
        evidence: '无校准记录;已下发的起机不等于实际已完成',
      }
    }
    if (records.length > 0) {
      const level = hasCalibration ? 3 : 2
      const spans = records.map(record => `第${record.round}轮 校验✓ 周期${record.epochStart}..${record.epochEnd}`).join(';')
      const continuable = checkpoint && !records.some(record => record.round === checkpoint.round)
      const extra = continuable
        ? `;保持域另有第${checkpoint.round}轮续测状态`
        : checkpoint
          ? ';保持域旧检查点已被交付记录接管'
          : ''
      return {
        delivered: true,
        level,
        label: LEVELS[level] + (continuable ? ' + 等级1 续测状态' : ''),
        evidence: `Flash记录:${spans}${extra}${hasCalibration ? '' : ';无有效校准,按未校准交付'}`,
      }
    }
    if (checkpoint) {
      return {
        delivered: false,
        level: 1,
        label: LEVELS[1],
        evidence: `保持域检查点 第${checkpoint.round}轮 已采${checkpoint.samples} 校验✓`,
      }
    }
    const readyAt = supply.forecast(gates.monitor, state.now)
    return {
      delivered: false,
      level: 0,
      label: LEVELS[0],
      awaiting: { need: gates.monitor, have: supply.energy, readyAt },
      evidence: '无记录、无保持域状态',
    }
  }

  return {
    state,
    costs,
    gates,
    samplesPerRound,
    energyNow: () => supply.energy,
    advanceField,
    brownout,
    repower,
    submit,
    saveCheckpoint,
    monitorRound,
    calibration,
    recover,
    status,
    emit,
  }
}
