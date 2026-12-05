// QQ 群策略：AstrBot 中转那一路的按群放行/屏蔽
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeGroupPolicy } from '../hub/qq-group-policy.js';

test('mode=all：所有群都放行（默认行为不变）', () => {
  const p = makeGroupPolicy({ mode: 'all' });
  assert.equal(p.allows('qq:group:123456789'), true);
  assert.equal(p.allows('qq:group:999'), true);
  assert.equal(p.allows('qq:group:unjudged'), true);
});

test('mode=allow：只放行名单里的群，判不出群号的桶一律不放', () => {
  const p = makeGroupPolicy({ mode: 'allow', groups: ['123456789', 777] });
  assert.equal(p.allows('qq:group:123456789'), true);
  assert.equal(p.allows('qq:group:777'), true, '数字群号按字符串比');
  assert.equal(p.allows('qq:group:999'), false);
  assert.equal(p.allows('qq:group:unjudged'), false);
  assert.equal(p.allows('qq:group'), false);
});

test('mode=deny：所有群都不回', () => {
  const p = makeGroupPolicy({ mode: 'deny', groups: ['123456789'] });
  assert.equal(p.allows('qq:group:123456789'), false);
  assert.equal(p.allows('qq:group:unjudged'), false);
});

test('私聊/桌面/别的通道不归群策略管', () => {
  for (const mode of ['all', 'allow', 'deny']) {
    const p = makeGroupPolicy({ mode, groups: ['123456789'] });
    assert.equal(p.allows('qq:private:12345678901'), true);
    assert.equal(p.allows('desktop'), true);
    assert.equal(p.allows('dsh:default'), true);
    assert.equal(p.allows(''), true);
  }
});

test('没写 mode：配了群号=allow，没配=all', () => {
  assert.equal(makeGroupPolicy({ groups: ['123456789'] }).allows('qq:group:999'), false);
  assert.equal(makeGroupPolicy({}).allows('qq:group:999'), true);
  assert.equal(makeGroupPolicy().allows('qq:group:999'), true);
});

test('非法 mode 不当成 deny，按群号兜底', () => {
  assert.equal(makeGroupPolicy({ mode: 'block', groups: ['1'] }).mode, 'allow');
  assert.equal(makeGroupPolicy({ mode: 'block' }).mode, 'all');
});

test('2026-12-03：add 只增不删，加完立即放行', () => {
  const p = makeGroupPolicy({ mode: 'allow', groups: ['123456789'] });
  assert.equal(p.allows('qq:group:999'), false);
  assert.equal(p.add('999'), true);
  assert.equal(p.allows('qq:group:999'), true);
  assert.equal(p.add('999'), false, '重复加应返回 false');
  assert.equal(p.add(''), false, '空群号不许加');
  assert.deepEqual(p.groups, ['123456789', '999']);
});

test('新增的群立即进入群聊放行规则：只放行新群，其余群仍挡', () => {
  // 模拟真实配置：mode=allow，只有一个老群。新加一个群后，
  // 老群和新群都放行，没加过的群依旧不放 —— 证明 add() 改的就是 allows() 读的那份名单。
  const p = makeGroupPolicy({ mode: 'allow', groups: ['123456789'] });
  const before = { old: p.allows('qq:group:123456789'), fresh: p.allows('qq:group:888888888') };
  assert.deepEqual(before, { old: true, fresh: false });

  assert.equal(p.add('888888888'), true);

  const after = {
    old: p.allows('qq:group:123456789'),
    fresh: p.allows('qq:group:888888888'),
    other: p.allows('qq:group:777777'),
    unjudged: p.allows('qq:group:unjudged'),
  };
  assert.deepEqual(after, { old: true, fresh: true, other: false, unjudged: false },
    '新群必须放行，但没加过的群/判不出群号的桶不能被连带放开');
});

test('deny 模式下 add 不偷偷放开群（写配置那一层也会先拦住）', () => {
  const p = makeGroupPolicy({ mode: 'deny', groups: ['123456789'] });
  assert.equal(p.add('888888888'), true);          // 底层只管名单，不碰 mode
  assert.equal(p.allows('qq:group:888888888'), false, 'deny 仍不放行');
  assert.equal(p.allows('qq:group:123456789'), false);
});
