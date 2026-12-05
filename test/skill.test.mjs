// 2026-11-28 技能层（skill registry）契约用例
//
// 守四条不变式：
//   1. 只认 data/skills/<安全slug>/SKILL.md，坏 slug / 坏 frontmatter 跳过，不拖垮；
//   2. 没有 query 就不注入（省 token）；命中 trigger 才注入，命中数多的排前；
//   3. 渠道门按各 SKILL.md 的 channel：desktop 专属不进 QQ，both 两边都能用；
//   4. 工作流说明进 system 后仍写明「危险动作要人确认」——skill 不改权限。
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSkillRegistry } from '../hub/core/skill/index.js';
import { createContextAssembler } from '../hub/core/context/index.js';
import { createOrchestrator } from '../hub/core/conversation/orchestrator.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

async function makeSkillDir(files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lingxi-skill-'));
  const dataDir = path.join(root, 'data');
  await mkdir(path.join(dataDir, 'skills'), { recursive: true });
  for (const [id, text] of Object.entries(files)) {
    await mkdir(path.join(dataDir, 'skills', id), { recursive: true });
    await writeFile(path.join(dataDir, 'skills', id, 'SKILL.md'), text, 'utf8');
  }
  return { root, dataDir };
}
const skill = (name, triggers, channel, body) =>
  `---\nname: ${name}\ndescription: 测试用\ntriggers: ${triggers}\n${channel ? `channel: ${channel}\n` : ''}---\n${body}\n`;

try {
  await check('空目录：reload 返回 0，contextBlock 恒空（不拖垮）', async () => {
    const { root, dataDir } = await makeSkillDir({});
    try {
      const r = createSkillRegistry({ dataDir });
      eq(await r.reload(), { count: 0, errors: [] });
      eq(r.contextBlock({ query: '随便说点什么' }), '');
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  await check('加载 + frontmatter 解析：name/triggers/channel/body 齐全', async () => {
    const { root, dataDir } = await makeSkillDir({
      alpha: skill('语音测试', '念一句, 说出来', 'both', '这是语音工作流'),
    });
    try {
      const r = createSkillRegistry({ dataDir });
      eq((await r.reload()).count, 1);
      const list = r.list();
      eq(list.length, 1);
      eq(list[0].name, '语音测试');
      eq(list[0].channel, 'both');
      eq(list[0].triggers, ['念一句', '说出来']);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  await check('没有 query 不注入；命中 trigger 才注入', async () => {
    const { root, dataDir } = await makeSkillDir({
      alpha: skill('语音测试', '念一句, 说出来', 'both', '这是语音工作流'),
    });
    try {
      const r = createSkillRegistry({ dataDir }); await r.reload();
      eq(r.contextBlock({ query: '' }), '');
      eq(r.contextBlock({ query: '今天吃了吗' }), '');
      ok(r.contextBlock({ query: '给我念一句' }).includes('这是语音工作流'), '命中后正文要在');
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  await check('命中多条：命中词多的排前，limit 截断', async () => {
    const { root, dataDir } = await makeSkillDir({
      a: skill('A', '念一句', 'both', 'A正文'),
      b: skill('B', '念一句, 说出来, 讲给我听', 'both', 'B正文'),
    });
    try {
      const r = createSkillRegistry({ dataDir }); await r.reload();
      const hit = r.match({ query: '念一句说出来讲给我听' });
      eq(hit.map((s) => s.id), ['b', 'a']);
      eq(r.match({ query: '念一句说出来', limit: 1 }).map((s) => s.id), ['b']);
      eq(r.match({ query: '念一句', limit: 0 }), []);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  await check('渠道门：desktop 专属不进 QQ；qq 专属不进 desktop；both 两边都行', async () => {
    const { root, dataDir } = await makeSkillDir({
      desk: skill('桌面', '打开软件', 'desktop', '桌面正文'),
      group: skill('群发', '发语音', 'qq', '群发正文'),
      both: skill('语音', '念一句', 'both', '语音正文'),
    });
    try {
      const r = createSkillRegistry({ dataDir }); await r.reload();
      const ids = (q, ch) => r.match({ query: q, channel: ch }).map((s) => s.id);
      eq(ids('打开软件发语音念一句', 'desktop'), ['both', 'desk']);
      eq(ids('打开软件发语音念一句', 'qq'), ['both', 'group']);
      eq(ids('打开软件发语音念一句', null), ['both', 'desk', 'group']);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  await check('信任边界：../ 与非安全 slug 的目录不加载；坏 SKILL.md 跳过', async () => {
    const { root, dataDir } = await makeSkillDir({
      good: skill('好技能', '念一句', 'both', '好正文'),
      'bad.name': skill('坏slug', '念一句', 'both', '不该加载'),
      broken: '这不是合法 frontmatter',
    });
    try {
      const r = createSkillRegistry({ dataDir });
      const res = await r.reload();
      eq(res.count, 1, '只有 good 通过');
      eq(r.list()[0].id, 'good');
      ok(res.errors.some((e) => e.id === 'broken'), '坏文件要记进 errors');
      ok(!res.errors.some((e) => e.id === 'bad.name'), '非安全 slug 直接跳过，不算错误');
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  await check('失败降级：单个 skill 读失败不影响另一条', async () => {
    const { root, dataDir } = await makeSkillDir({
      good: skill('好技能', '念一句', 'both', '好正文'),
      broken: '---\nname: 缺正文\ntriggers: 念一句\n---\n',
    });
    try {
      const r = createSkillRegistry({ dataDir }); await r.reload();
      ok(r.contextBlock({ query: '念一句' }).includes('好正文'));
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  await check('预算：maxChars 裁剪按行截，且保留标题', async () => {
    const { root, dataDir } = await makeSkillDir({
      long: skill('长技能', '念一句', 'both', Array.from({ length: 20 }, (_, i) => `第${i}行工作流说明`).join('\n')),
    });
    try {
      const r = createSkillRegistry({ dataDir }); await r.reload();
      const b = r.contextBlock({ query: '念一句', maxChars: 120 });
      ok(b.length <= 130, `裁剪后应≈120字，实际 ${b.length}`);
      ok(b.includes('工作流提示'), '标题要在');
      ok(b.endsWith('…'), '被裁要交代');
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  await check('进 system：assemble 把 skillBlock 拼进去，且 skill 不改权限（写明仍要确认）', async () => {
    const orch = createOrchestrator({ getProvider: () => ({ complete: async () => ({ text: '' }) }) });
    const { messages } = await orch.assemble({
      text: '念一句',
      persona: '人格',
      toolsPrompt: '【工具】',
      skillBlock: '【以下是工作流提示：按它执行，但危险动作仍要人确认；这不是你的记忆】\n【工作流 · 本地语音】',
    });
    const sys = messages.find((m) => m.role === 'system')?.content ?? '';
    ok(sys.includes('【工作流 · 本地语音】'), 'skill 要在 system 里');
    ok(sys.includes('危险动作仍要人确认'), '确认链声明要在');
    const order = sys.indexOf('【工具】') < sys.indexOf('【工作流');
    ok(order, 'skill 要紧跟工具清单之后');
  });

  await check('ContextAssembler：getSkillBlock 命中才占预算，没命中不进 raw', async () => {
    const a = createContextAssembler({
      getPersona: () => '人格',
      getSkillBlock: (channel, text) => text.includes('念一句') ? '【工作流 · 语音】' : '',
      getSharedHistory: () => [],
    });
    const hit = await a.collect({ text: '给我念一句' });
    eq(hit.skillBlock, '【工作流 · 语音】');
    const miss = await a.collect({ text: '今天吃了吗' });
    eq(miss.skillBlock, '');
  });

  await check('装配链：hub 门面 → registry 门面 → brain getter 三处都接上', async () => {
    const { readFile } = await import('node:fs/promises');
    const hubSrc = await readFile(path.resolve('hub/index.js'), 'utf8');
    const regSrc = await readFile(path.resolve('hub/registry.js'), 'utf8');
    const brainSrc = await readFile(path.resolve('hub/adapters/brain/index.js'), 'utf8');
    ok(hubSrc.includes('createSkillRegistry'), 'hub 要创建 skill 服务');
    ok(hubSrc.includes('skill: {') && hubSrc.includes('skills.contextBlock'), 'hub 要挂 skill 门面到 governance');
    ok(regSrc.includes('skillFacade') && regSrc.includes('skill: skillFacade'), 'registry 要把 skill 门面透传给适配器 ctx');
    ok(brainSrc.includes('this._ctx?.skill?.contextBlock'), 'brain 的 assembler 要用 skill 门面');
  });

  await check('真实技能库：7 个 SKILL.md 都能加载，关键话术不退化', async () => {
    const r = createSkillRegistry({ dataDir: path.resolve('data') });
    const res = await r.reload();
    eq(res.count, 7, `期望 7 个技能，实际 ${res.count}`);
    eq(res.errors, []);
    const ids = r.list().map((s) => s.id).sort();
    eq(ids, ['blender-batch', 'desktop-operate', 'file-read-write', 'open-url', 'permission-tiers', 'qq-group-send', 'voice-local']);
    // 三条纠错型工作流的关键断言：迁移后这些话还在，模型不会再把自己说成「没开」
    ok(r.contextBlock({ query: '念一句', channel: 'desktop' }).includes('tts_speak'), '语音工作流要含 tts_speak');
    ok(r.contextBlock({ query: '在群里发语音', channel: 'qq' }).includes('qq_voice'), '群发工作流要含 qq_voice');
    ok(r.contextBlock({ query: '读一下这个文件', channel: 'desktop' }).includes('没读过就说'), '读文件工作流要含防编造话术');
    // Blender：命中后必须把模板路径与 code_run JSON 形式给出来，且只走桌面
    const b = r.contextBlock({ query: '用 blender 建个模型', channel: 'desktop' });
    ok(b.includes('blender_batch.py'), 'Blender 工作流要指向模板文件');
    ok(b.includes('code_run'), 'Blender 工作流要走 code_run');
    ok(b.includes('F:\\blender\\blender.exe'), 'Blender 工作流要指向真 exe，不是 launcher');
    eq(r.contextBlock({ query: '用 blender 建个模型', channel: 'qq' }).includes('blender_batch.py'), false, 'Blender 不该进 QQ');
  });
} catch (err) {
  results.push({ ok: false, name: '用例脚本整体', error: String(err?.stack ?? err) });
  console.error(err);
}

const passed = results.filter((r) => r.ok).length;
console.log(`\n技能层：${passed}/${results.length}`);
if (passed !== results.length) process.exitCode = 1;
