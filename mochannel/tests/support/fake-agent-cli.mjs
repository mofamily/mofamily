// 测试用的假「一次性问答命令行」：从标准输入读问题，按第一个参数决定怎么回答。
//   echo   把问题原样输出（前面加「回答：」）
//   json   输出一份 JSON，回答在 result.text
//   args   不读标准输入，把收到的全部参数用 | 连起来输出
//   fail   输出一行错误到标准错误，退出码 2
//   empty  什么都不输出，退出码 0
//   hang   什么都不做
import readline from 'node:readline';

const mode = process.argv[2] ?? 'echo';
if (mode === 'hang') { setInterval(() => {}, 1000); }
else if (mode === 'args') { process.stdout.write(process.argv.slice(3).join('|')); }
else if (mode === 'fail') { process.stderr.write('MISSING_CREDENTIAL: no API key for provider route\n'); process.exitCode = 2; }
else {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { input += chunk; });
  process.stdin.on('end', () => {
    if (mode === 'empty') return;
    if (mode === 'json') { process.stdout.write(JSON.stringify({ result: { text: `回答：${input.trim()}` } })); return; }
    process.stdout.write(`回答：${input.trim()}`);
  });
}
