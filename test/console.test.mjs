import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import {
  connectBoard,
  createLab,
  decodeCheckpoint,
  decodeRecord,
  encodeCheckpoint,
  encodeRecord,
  sensorAt,
} from '../bench/console.mjs'
import { createSupply } from '../bench/supply.mjs'
import { loadCase, runArrangement, startBoard } from '../bench/arrangements.mjs'

const caseData = await loadCase('data')
const { contract } = caseData
const quiet = () => {}

async function makeLab(client, options = {}) {
  await client.send('inspect') // 让客户端先拿到 boot 计数,作为当前供电周期
  const supply = createSupply({ energy: 30, ...options })
  return createLab({ client, supply, contract, now: 63, log: quiet, ...options })
}

test('检查点与交付记录的编码、校验和及篡改检测', () => {
  const checkpoint = { epoch: 3, task: 6, round: 5, samples: 1, acc: 7, refs: 2 }
  const bytes = encodeCheckpoint(checkpoint)
  assert.equal(bytes.length, 16)
  assert.deepEqual(decodeCheckpoint(bytes), { valid: true, ...checkpoint })
  const torn = [...bytes]
  torn[4] ^= 0xff
  assert.equal(decodeCheckpoint(torn).valid, false)
  const record = { task: 34, kind: 2, round: 0, epochStart: 2, epochEnd: 2, value: 900 }
  assert.deepEqual(decodeRecord(encodeRecord(record)), { valid: true, ...record })
  assert.equal(decodeRecord(new Array(16).fill(0xff)).valid, false)
})

test('出厂镜像的保持域是可解码的独立已存记录', async () => {
  const initial = await readFile('data/initial.bin')
  const checkpoint = decodeCheckpoint([...initial.subarray(0, 16)])
  assert.equal(checkpoint.valid, true)
  assert.equal(checkpoint.task, 6)
  assert.equal(checkpoint.round, 5)
  assert.equal(checkpoint.samples, 1)
  assert.equal(checkpoint.acc, 7)
})

test('供电模型:旧 ADC 的放电滞后与采样误差、负载与预测', () => {
  const supply = createSupply({ energy: 10, capacity: 30, capMv: [2400, 2700], errorMv: 0 })
  assert.equal(supply.trueMv(), 2500)
  assert.equal(supply.adcSample(), 25)
  assert.ok(supply.spend(6)) // 真实电压跌到 2440mV
  assert.equal(supply.adcSample(), 25) // 放电滞后:仍报上一轮的 2500mV
  assert.equal(supply.adcSample(), 24) // 再下一轮才追上真实值
  assert.equal(supply.spend(10), false) // 余量不足,负载无法取电
  const noisy = createSupply({ energy: 21, errorMv: 80, seed: 7 })
  for (let index = 0; index < 30; index += 1) {
    const sample = noisy.adcSample() * 100
    assert.ok(Math.abs(sample - noisy.trueMv()) <= 80 + 100) // 误差带 + 滞后一格
  }
  const charging = createSupply({ energy: 0, solar: [1] })
  assert.equal(charging.forecast(5, 10), 15)
  const capped = createSupply({ energy: 0, solar: [1], capacity: 3 })
  assert.equal(capped.forecast(5, 10), null) // 电容装不下,永远等不到
})

test('欠压后普通域丢失、保持域存活、寄存器复位', { timeout: 15000 }, async () => {
  const { client, stop } = await startBoard('data')
  try {
    const lab = await makeLab(client)
    await client.send('write', { area: 'ram', offset: 32, bytes: [1, 2, 3, 4] }) // 普通域在办数据
    await lab.saveCheckpoint({ number: 33 }, 1, { samples: 2, acc: 99 })
    await lab.brownout('测试注入')
    await lab.repower()
    assert.equal(client.boot(), 2)
    assert.equal((await client.send('read', { area: 'ram', offset: 32, count: 4 })).bytes.join(','), '0,0,0,0')
    assert.equal((await client.send('reg-read', { name: 'task' })).value, 0) // 在办痕迹随普通域复位
    const { checkpoint } = await lab.recover()
    assert.equal(checkpoint.task, 33)
    assert.equal(checkpoint.acc, 99)
  } finally {
    await stop()
  }
})

test('校准必须连着取得两次同周期参考;注入欠压则作废', { timeout: 15000 }, async () => {
  const { client, stop } = await startBoard('data')
  try {
    const task = { number: 34, kind: 'calibration' }
    const first = await makeLab(client)
    const ok = await first.calibration(task)
    assert.equal(ok.complete, true)
    assert.equal(ok.record.epochStart, ok.record.epochEnd)
    // 第二次取证在两次参考之间注入欠压
    const second = await makeLab(client)
    const interrupted = await second.calibration(task, {
      afterRef: async index => {
        if (index === 0) {
          await second.brownout('测试注入')
          await second.repower()
        }
      },
    })
    assert.equal(interrupted.complete, false)
    assert.equal(interrupted.reason, 'cross-epoch')
    const { records } = await second.recover()
    assert.equal(records.filter(record => record.kind === 2).length, 1) // 只有第一次成立的记录
  } finally {
    await stop()
  }
})

test('监测轮可从保持域检查点续测,记录跨供电周期', { timeout: 15000 }, async () => {
  const { client, stop } = await startBoard('data')
  try {
    const lab = await makeLab(client)
    const task = { number: 33, kind: 'monitor' }
    const part = await lab.monitorRound(task, 1, { stopAfterSamples: 2 })
    assert.equal(part.complete, false)
    await lab.saveCheckpoint(task, 1, { samples: part.samples, acc: part.acc })
    await lab.brownout('测试注入')
    await lab.repower()
    const { checkpoint } = await lab.recover()
    const done = await lab.monitorRound(task, 1, { resume: checkpoint })
    assert.equal(done.complete, true)
    assert.equal(done.record.epochStart, 1)
    assert.equal(done.record.epochEnd, 2)
    // 校验和 = 保持域累计(f64、f65 两样本) + 板上普通域读回(f67、f68 样本与 f69 参考)
    const expected = (part.acc + sensorAt(67) + sensorAt(68) + sensorAt(69)) & 0xffff
    assert.equal(done.record.value, expected)
  } finally {
    await stop()
  }
})

test('撕裂的 Flash 写不构成交付证据', { timeout: 15000 }, async () => {
  const { client, stop } = await startBoard('data')
  try {
    const bytes = encodeRecord({ task: 33, kind: 1, round: 1, epochStart: 1, epochEnd: 1, value: 7 })
    const cut = await client.send('write', { area: 'flash', offset: 0, bytes, cutAfter: 4 })
    assert.equal(cut.written, 4)
    assert.equal(cut.powered, false)
    await client.send('power-on')
    const lab = await makeLab(client)
    const { records } = await lab.recover()
    assert.equal(records.length, 0)
  } finally {
    await stop()
  }
})

test('能量耗尽触发真实欠压,任务不能仅凭下发标为完成', { timeout: 15000 }, async () => {
  const { client, stop } = await startBoard('data')
  try {
    const lab = await makeLab(client, { energy: 1 })
    const result = await lab.calibration({ number: 34, kind: 'calibration' })
    assert.equal(result.complete, false)
    assert.equal(lab.state.powered, false) // 真实欠压,板已掉电
    await lab.repower()
    const { records } = await lab.recover()
    assert.equal(records.length, 0)
    const status = lab.status(34, 'calibration')
    assert.equal(status.delivered, false)
  } finally {
    await stop()
  }
})

test('两种安排对相同续测来件给出不同的实际状态和证据', { timeout: 20000 }, async () => {
  const a = await runArrangement('A', caseData, { energy: 21 })
  const b = await runArrangement('B', caseData, { energy: 21 })
  const pick = (result, number) => result.followUps.find(follow => follow.number === number)
  // 安排A:监测一轮已交付且有续测状态;校准等待能量
  assert.equal(pick(a, 33).delivered, true)
  assert.equal(pick(a, 33).level, 2)
  assert.equal(pick(a, 34).delivered, false)
  assert.ok(pick(a, 34).awaiting.need > pick(a, 34).awaiting.have)
  // 安排B:高精度双参考已交付;监测未执行
  assert.equal(pick(b, 34).delivered, true)
  assert.equal(pick(b, 33).delivered, false)
  // 保持域证据不同:A 覆写为任务33的续测状态,B 仍是出厂的独立记录
  assert.equal(a.checkpoint.task, 33)
  assert.equal(b.checkpoint.task, 6)
  // 没有任何一种安排同时兑现两件 —— 不能仅靠估算剩余电量把两件都标为完成
  for (const result of [a, b]) {
    assert.ok(result.followUps.some(follow => !follow.delivered))
  }
})
