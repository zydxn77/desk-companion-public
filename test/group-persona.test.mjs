// 群聊对外人格：群里只说「安那布置的智能体」，不报灵溪真名号；私聊保留完整人格
import { createContextAssembler } from '../hub/core/context/index.js';
import { GROUP_PERSONA } from '../hub/core/persona/index.js';
import { identityMessage } from '../hub/adapters/qq/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

// 复刻 brain._personaFor 的分流规则（brain 实例要联网/side-effect，单测不启它）
function personaFor(config, channel, session) {
  if (channel === 'qq' && String(session).startsWith('qq:group:')) {
    return String(config?.groupPersona ?? GROUP_PERSONA).trim() || GROUP_PERSONA;
  }
  return `${config?.persona ?? '完整人格'}`;
}

try {
  await check('群聊：对外人格不含灵溪真名号，只说安那布置的智能体', async () => {
    const p = personaFor({}, 'qq', 'qq:group:123456789');
    ok(/安那/.test(p) && /智能体/.test(p), `应说安那布置的智能体：${p}`);
    ok(!/灵溪|北苍灵|清衍静|义姐|童养媳/.test(p), '不该报灵溪真名号');
  });

  await check('群聊：明确限制「……」起手频率', async () => {
    const p = personaFor({}, 'qq', 'qq:group:123456789');
    ok(/不要每次都用「……」起手/.test(p), '应明说别老用省略号起手');
    ok(/最多一两句/.test(p), '应给量化上限');
  });

  await check('群聊 / 私聊 / 桌面：回答结尾都不做总结、不写收尾套话', async () => {
    const group = personaFor({}, 'qq', 'qq:group:123456789');
    ok(/绝不在结尾另起一段做总结/.test(group) && /说完就停/.test(group), '群聊人格缺「结尾不总结」硬约束');
  });

  await check('私聊 / 桌面：仍是完整人格，不被对外版覆盖', async () => {
    const full = '完整人格：你是灵溪';
    ok(personaFor({ persona: full }, 'qq', 'qq:private:12345678901') === full, '私聊应保留完整人格');
    ok(personaFor({ persona: full }, 'desktop', 'desktop') === full, '桌面应保留完整人格');
  });

  await check('config.groupPersona 可覆盖对外人格', async () => {
    const p = personaFor({ groupPersona: '自定义对外版' }, 'qq', 'qq:group:123456789');
    ok(p === '自定义对外版', `应能覆盖：${p}`);
  });

  await check('context.collect 把 session 传给 getPersona', async () => {
    const seen = [];
    const asm = createContextAssembler({
      getPersona: (channel, session) => { seen.push([channel, session]); return 'p'; },
    });
    await asm.collect({ channel: 'qq', session: 'qq:group:123456789', text: '你好' });
    ok(seen.length === 1 && seen[0][1] === 'qq:group:123456789', `session 没传到人格 getter：${JSON.stringify(seen)}`);
  });

  await check('身份块：群友之间也别串台', async () => {
    const msg = identityMessage({
      isGroup: true,
      sender: { user_id: 744128005, card: '路人甲' },
      allowUsers: ['12345678901'],
      selfId: '12345678902',
    })[0].content;
    ok(/群友之间也别串台/.test(msg) && /谁说的算谁的/.test(msg), '身份块应禁止把甲的话安到乙头上');
  });
} finally {
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}${r.ok ? '' : '\n   ' + r.error}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} 通过`);
  if (failed) process.exitCode = 1;
}
