# -*- coding: utf-8 -*-
"""群聊过滤补丁：只有 @她 / 引用她的群消息才处理；图片只在 @她 时保留。"""
import asyncio
import sys

PLUGINS = r"I:\desk-companion\astrbot\astrbot\data\plugins"
sys.path.insert(0, PLUGINS)

import astrbot_plugin_lingxi_identity.main as plugin  # noqa: E402
from astrbot.api.message_components import At, Image, Plain, Reply  # noqa: E402
from astrbot.core.platform.sources.aiocqhttp.aiocqhttp_platform_adapter import AiocqhttpAdapter  # noqa: E402

SELF = "12345678902"


class FakeAbm:
    pass


async def fake_original(self, event, get_reply=True):
    return event


def build(group, *, at=None, reply_sender=None):
    abm = FakeAbm()
    abm.self_id = SELF
    abm.group_id = "123456789" if group else ""
    abm.message = [Plain(text="hi")]
    if at == "self":
        abm.message.append(At(qq=SELF, name="灵溪"))
    elif at == "other":
        abm.message.append(At(qq="12345678901", name="阿锦"))
    elif at == "all":
        abm.message.append(At(qq="all", name="全体成员"))
    abm.message.append(Image(file="a.jpg"))
    abm.message.append(Reply(id="1", chain=[Plain(text="x"), Image(file="b.jpg")],
                             sender_id=reply_sender or "99999"))
    return abm


async def main():
    AiocqhttpAdapter._convert_handle_message_event = fake_original
    AiocqhttpAdapter._lingxi_no_group_image = False
    await plugin.LingxiIdentityPlugin.disable_group_image_download(None)

    assert getattr(AiocqhttpAdapter, "_lingxi_no_group_image", False), "补丁没装上"

    # 群里没有叫她：整条消息丢掉 —— 不 wake、不进大脑、不落记忆
    quiet = await AiocqhttpAdapter._convert_handle_message_event(None, build(True))
    assert quiet is None, "普通群闲聊不应被处理"

    at_other = await AiocqhttpAdapter._convert_handle_message_event(
        None, build(True, at="other"))
    assert at_other is None, "@别人不算叫她"

    at_all = await AiocqhttpAdapter._convert_handle_message_event(
        None, build(True, at="all"))
    assert at_all is None, "@全体不算叫她"

    # @她：消息放行，图片保留（她才看图）
    at_me = await AiocqhttpAdapter._convert_handle_message_event(
        None, build(True, at="self"))
    assert at_me is not None, "@她的群消息应放行"
    assert any(isinstance(c, Image) for c in at_me.message), "@她时图片应保留"
    reply = next(c for c in at_me.message if isinstance(c, Reply))
    assert any(isinstance(c, Image) for c in reply.chain), "@她时引用图片也应保留"

    # 引用她但没 @：消息放行（她被回复了），但图片不下载
    quoted = await AiocqhttpAdapter._convert_handle_message_event(
        None, build(True, reply_sender=SELF))
    assert quoted is not None, "引用她的群消息应放行"
    assert not any(isinstance(c, Image) for c in quoted.message), "没 @ 的群图应摘掉"
    quoted_reply = next(c for c in quoted.message if isinstance(c, Reply))
    assert not any(isinstance(c, Image) for c in quoted_reply.chain), "引用里的图也要摘掉"

    # 私聊完全不动
    priv = await AiocqhttpAdapter._convert_handle_message_event(None, build(False))
    assert any(isinstance(c, Image) for c in priv.message), "私聊图片被误删了"

    print("group filter: 7/7 checks passed (quiet dropped, at-self keeps images, "
          "reply-to-self strips images, private kept)")


if __name__ == "__main__":
    asyncio.run(main())
