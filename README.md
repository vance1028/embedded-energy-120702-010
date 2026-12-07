# 采能节点的任务执行和状态恢复

板卡、各侧测量和存储图均为本地合成材料。使用 Node.js 22.14.0 和内置库。模拟板可独立启动，由外部来件操作寄存器和字节存储。

```text
npm run board -- 7560
npm test
```

接口详见《接口》。board.json 记录存储布局与寄存器，contract.json 为本实验的采样及办理约束，shift.json 保留独立观测与申请。用另一套放在同目录结构下的合成板数据时，可将数据目录作为启动参数。

## 能效实验控制台

`npm run lab` 运行实验员控制台（bench/run-experiment.mjs）：合成电源域（太阳能输入波形、超级电容、旧 ADC 的采样误差与放电滞后、新板回报的负载真实起止与电容读数），在独立板卡进程上实际提交监测与校准两类任务，执行开关域并注入欠压，再按真实寄存器与保持域记录办理续测。默认对同一窗口跑两种安排（先低耗监测 / 先高精度双参考），比较相同后续测量请求下不同的实际状态与证据——已下发的起机不等于实际已完成，不能仅凭估算剩余电量把两件都标为完成。

可用参数改变电容及负载数据，例如：

```text
node bench/run-experiment.mjs --energy=16 --arrange=b
node bench/run-experiment.mjs --cap=2400,2700 --capacity=30 --cost-calibration=18 --cost-monitor=11 --cost-save=4
```

控制台模块：bench/supply.mjs（合成电源域）、bench/console.mjs（板卡客户端、检查点与交付记录、任务办理、恢复与交付核对）、bench/arrangements.mjs（恢复分类与两种安排）。
