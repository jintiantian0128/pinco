import re, json,zipfile,html
from pathlib import Path
from urllib.parse import urlsplit
out=Path('out')
rows=json.loads(Path('rows.json').read_text())
def fmt(t):
    return re.sub(r'\*\*([^*\n]+)\*\*',r'<b>\1</b>',html.escape(t.strip()))
s=Path('style.html').read_text()
for i in range(2):
    a=[x for x in rows if x['case']==i and x['stage']!='cleaned']
    assert len(a)==5+i and any(x['stage']=='cleaned' and x['case']==i for x in rows)
    loc,title,about,filters=[
        ('重庆　/　计算机本科应届生','零实习，校园项目能帮我找到什么工作？','做过一个校园问答助手。访谈了 8 位同学，用 SQL 整理了 60 条问题，画了原型。项目还没上线。','重庆 · 0 年经验'),
        ('北京　/　两年客服产品经验','从客服产品转到 AI 产品，第一周怎么站稳脚跟？','参与过问答模型灰度评测，整理过 80 条工单。看看这段经历能支撑哪些判断，再模拟一次入职后的困难对话。','北京 · 2 年经验')][i]
    s+=f'<article id="c{i}"><div class="hero"><small>模拟人物　·　{loc}</small><h1>{title}</h1><p>{about}</p></div><div class="guide">'
    for n,x in enumerate(a,1):
        s+=f'<a href="#s{i}-{n}">{n:02}　{fmt(x["stage"])}</a>'
    s+='</div>'
    for n,x in enumerate(a,1):
        s+=f'<section id="s{i}-{n}"><h2><span>{n:02} /</span>{fmt(x["stage"])}</h2>'
        if x['stage']=='匹配判断':
            s+='<div class="tag">阅读提示　未提到的经历仍待确认。整理问题不能直接当作已完成分类或归因。</div>'
        if x['stage']=='入职第一周':
            s+='<div class="tag">接下来模拟入职另一家虚构的智能客服公司。情节与上面的招聘企业无关，也不代表获得了录用。</div>'
        if 'job' in x:
            j=x['job']
            link=urlsplit(j['source_url'])
            assert link.scheme=='https' and link.netloc=='www.zhaopin.com' and link.path.startswith('/jobdetail/') and x['saved']
            s+=f'<div class="ask"><span class="who">岗位搜索</span>AI 产品　·　{filters}</div>'
            s+=f'<div class="reply job"><div class="meta"><span>本次返回 {x["count"]} 个候选　·　选看其中 1 个</span><span>✓ 已保存</span></div><h3>{fmt(j["title"])}</h3><div>{fmt(j["company"])}　·　{fmt(j["location"])}</div><p>{fmt(j["jd_description"])}</p><p>{fmt(j["requirements"])}</p><a href="{html.escape(j["source_url"])}" target="_blank" rel="noopener noreferrer">查看{fmt(j["source"])}原页 ↗</a><div class="meta">采集于 {j["retrieved_at"][:10]}，是否在招及完整要求以原页为准。</div></div>'
        else:
            s+=f'<div class="ask"><span class="who">求职者</span>{fmt(x["prompt"])}</div><div class="reply"><span class="who">Pinco</span>{fmt(x["answer"])}</div>'
        s+='</section>'
    s+='<div class="next"><a href="#top">回到顶部 ↑</a><label for="t'+str(1-i)+'">'+['看两年经验转型 →','看零经验求职 →'][i]+'</label></div></article>'
s+='''<footer>以上为 Pinco 线上服务的实际输入和回答，使用虚构人物，按对话顺序重新排版。岗位从筛选结果中手动选取，演示账户已清理，未向企业投递。AI 的判断仅供参考，练习方案需与真实工作成果分开。使用工单做练习时请使用模拟样本或获得授权并脱敏的数据。</footer></main>
<script>for(const el of document.querySelectorAll('input'))el.addEventListener('change',()=>{window.scrollTo(0,0)})</script></body></html>'''
assert not any(x in s for x in ('device_id','session_token','哪一轮面试','PINCO_REPLAY'))
(out/'Pinco-完整对话演示.html').write_text(s)
captions=["""零实习，简历上只有一个没上线的课程项目，能投 AI 产品吗？

我拿这个问题跑了一遍 Pinco。设定是重庆的计算机本科应届生，做过校园问答助手，手里有 8 次访谈、60 条问题和一份原型。

第一步是选方向。喜欢琢磨同学为什么问，写训练代码却很吃力。Pinco 建议先用一周试产品岗。

我接着在重庆筛了 0 年经验的 AI 产品岗，保存了一份经验不限的 AI 产品助理职位。它希望候选人能整理需求、懂原型，会 SQL 更好。这三项，课程项目都能说得清。可一问怎么评估回答好不好，短板也出来了。

如果你也做过类似项目，可以挑一类高频问题，写下用规则答和用模型答，分别要通过哪些测试。请两个人试一遍，看看他们在哪一步卡住。做完再把观察写进简历。

你卡在哪一步，选方向、找岗位，还是面试被追问？可以在微信小程序里搜「Pinco AI职场学姐」，拿一个自己的项目试试。别贴身份证、电话或内部材料。

模拟人物，Pinco 线上实测节选，问答经精简。岗位为 2026 年 12 月搜索示例，是否在招以招聘原页为准。没有实际投递。

#应届生求职 #AI产品经理 #零实习 #课程项目 #Pinco""",
"""做了两年客服产品，面试 AI 产品经理时怎么讲那 80 条工单？

这次给 Pinco 的设定很具体。做过知识库检索改版，整理过 80 条答非所问的工单，参与过模型灰度评测。没有训练模型，也没有上线收益数字。

在北京筛到大模型产品经理岗位后，我挑了一个面试追问。「换个更强的模型，问题就解决了吗？」

先把这 80 条分清。知识库没有答案，和有答案却没搜出来，是两种问题。检索命中了，生成仍然跑偏，才值得单独比较模型。没有做过的分析，就说接下来会怎么做。

我又把时间往后推了一步。假设到了另一家智能客服公司，领导只说“把答非所问降下来”，连数据都没给。第一周交什么？如果开会被一句话否定，回家越想越难受，能不能先不用列任务？

最后两页就是 Pinco 的回应。如果你也在转岗，试试把“我具体做过什么”和“我还没做过什么”一起告诉它。

模拟人物，Pinco 线上实测节选，问答经精简。岗位为 2026 年 12 月搜索示例，在招状态以招聘原页为准。入职故事纯属虚构，与招聘企业无关。练习请用模拟或经授权并脱敏的数据。

#AI产品经理 #转行求职 #面试准备 #入职第一周 #Pinco"""]
with zipfile.ZipFile(out/'Pinco-两组发布图文.zip','w',compression=zipfile.ZIP_DEFLATED) as z:
    for k,folder in enumerate(['01-零经验求职','02-AI产品转型'],1):
        cards=json.loads(Path(f'c{k}.json').read_text())
        z.writestr(f'{folder}/发布文案.txt',captions[k-1].encode('utf-8-sig'))
        for n,card in enumerate(cards):
            z.write(f'show{k}-{n:02}.png',f'{folder}/{n+1:02}-'+('封面' if n==0 else card["label"].split('/')[-1].strip())+'.png')
with zipfile.ZipFile(out/'Pinco-两组发布图文.zip') as z:
    assert z.testzip() is None
    print(z.namelist())
