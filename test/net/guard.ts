// Network tests are opt-in: some machines must never run them.
if (process.env.SUIDESK_NET_TEST !== '1') {
  console.error('网络测试默认不运行。请在允许测试网络的机器上设置 SUIDESK_NET_TEST=1 后再执行。');
  process.exit(3);
}
