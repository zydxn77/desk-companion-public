// 媒体类型判定：视频 / 音乐
import { classifyMediaKind } from '../hub/adapters/audio/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

try {
  await check('SMTC 说 Video 就是视频', async () => eq(classifyMediaKind({ app: 'MSEdge', title: 'x', kind: 'video' }), 'video'));
  await check('SMTC 说 Music 且无视频线索 → 音乐', async () => eq(classifyMediaKind({ app: 'QQMusic.exe', title: '牧羊人', kind: 'music' }), 'music'));
  await check('视频播放器自报 Music 也要判成视频（实测 anich.exe）', async () => eq(classifyMediaKind({ app: 'anich.exe', title: '逆天邪神', kind: 'music' }), 'video'));
  await check('剧集标题兜底：第 63 集', async () => eq(classifyMediaKind({ app: 'player.exe', title: '某剧 第 63 集', kind: '' }), 'video'));
  await check('电影/纪录片/直播等标题也算视频', async () => {
    eq(classifyMediaKind({ app: 'x.exe', title: '某纪录片', kind: '' }), 'video');
    eq(classifyMediaKind({ app: 'x.exe', title: '某电影', kind: '' }), 'video');
  });
  await check('图片不单独成类：归音乐侧', async () => eq(classifyMediaKind({ app: 'Photos', title: 'a.jpg', kind: 'image' }), 'music'));
  await check('什么都没有时默认音乐', async () => eq(classifyMediaKind({}), 'music'));
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
