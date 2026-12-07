// 合成电源域:太阳能输入波形、超级电容、旧电压 ADC(采样误差 + 放电滞后)、
// 新板真实回报(负载起止与电容读数)。全部为本地合成数据,
// 电容与负载参数可在构造时覆盖,以改变实验条件。

export function createSupply(options = {}) {
  const capMv = options.capMv ?? [2400, 2700] // 电容电压窗口(mV)
  const capacity = options.capacity ?? 30 // 满电对应的能量单位
  const errorMv = options.errorMv ?? 80 // 旧 ADC 采样误差 ±mV
  const solar = options.solar ?? [2, 0, 1, 3, 0, 1, 0, 2] // 太阳能输入波形(单位/拍,短时波动)
  let energy = options.energy ?? 21 // 真实剩余能量(新板可见;旧 ADC 只见滞后电压)
  let seed = options.seed ?? 1
  let laggedMv = null // 旧 ADC 放电滞后:回报上一轮的真实电压

  function noise() {
    // 确定性合成噪声,同一 seed 可复现
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed
  }

  function solarAt(tick) {
    return solar[tick % solar.length]
  }

  function harvest(tick) {
    const gained = solarAt(tick)
    energy = Math.min(capacity, energy + gained)
    return gained
  }

  function spend(units) {
    if (energy < units) return false
    energy -= units
    return true
  }

  function trueMv() {
    const ratio = Math.max(0, Math.min(1, energy / capacity))
    return Math.round(capMv[0] + (capMv[1] - capMv[0]) * ratio)
  }

  function adcSample() {
    // 旧 ADC:先取上一轮真实电压(放电滞后),再叠加 ±errorMv 采样误差,量化到 100mV 寄存器
    const mv = laggedMv ?? trueMv()
    laggedMv = trueMv()
    const noisy = mv + (noise() % (2 * errorMv + 1)) - errorMv
    return Math.round(noisy / 100)
  }

  function forecast(target, fromTick) {
    // 按当前合成波形预计能量达到 target 的现场拍;达不到返回 null
    let guess = energy
    let tick = fromTick
    while (guess < target && tick < fromTick + 1000) {
      guess = Math.min(capacity, guess + solarAt(tick))
      tick += 1
    }
    return guess >= target ? tick : null
  }

  return {
    solarAt,
    harvest,
    spend,
    trueMv,
    adcSample,
    forecast,
    get energy() {
      return energy
    },
  }
}
