"""Run two public journeys using synthetic profiles. Delete only accounts created here."""
import json
import time
import uuid
from urllib.request import Request, urlopen
from urllib.error import HTTPError
from concurrent.futures import ThreadPoolExecutor

EXPECTED = "ea68abd1fde400a87876e75536ab4708ea4af4e6"
HOST = "https://flask-jk7n-277209-9-1430442234.sh.run.tcloudbase.com"
def call(path, data=None, token=None, method=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["X-Pinco-Session"] = token
    raw = json.dumps(data, ensure_ascii=False).encode() if data is not None else None
    req = Request(HOST + path, raw, headers, method=method)
    for wait in (0, 12, 32):
        time.sleep(wait)
        try:
            with urlopen(req, timeout=110) as response:
                return json.loads(response.read() or b'{}')
        except HTTPError as exc:
            if exc.code not in (502, 503, 504) or wait==32:
                raise
            exc.close()

def emit(i, **values):
    print("PINCO_REPLAY",json.dumps(dict(case=i,**values),ensure_ascii=False),flush=True)

def journey(i):
    city,years,listing = [('重庆',0,'CC620393830J40888687809'),('北京',2,'CC120019970J40650720303')][i]
    session = call('/api/v1/miniapp/bootstrap',dict(device_id='pinco-public-demo-'+uuid.uuid4().hex,platform='public-agent-smoke',nickname='求职演示'))
    uid, token = session["user"]["user_id"], session["session_token"]
    history=[]
    def say(stage, prompt, scenario="general"):
        history.append(dict(role="user",content=prompt))
        req=dict(user_id=uid,request_id='demo-'+uuid.uuid4().hex,scenario=scenario,messages=history[-16:])
        answer=call('/api/v1/chat',req,token)['response'].strip()
        assert answer
        if stage in ['入职第一周','情绪支持']:
            assert '哪一轮面试' not in answer and '为了给你更贴合的建议' not in answer, 'irrelevant clarification'
        if stage=='简历辅导':
            assert not any(word in answer for word in ('独立绘制','并归类','归了类','负责上线','并分类','分类整理','主导开发')), 'added unsupported resume action'
        history.append(dict(role='assistant',content=answer))
        emit(i,stage=stage,prompt=prompt,answer=answer)
    try:
        if i==0:
            say('方向探索','我是计算机专业本科应届生，打算留在重庆，零实习、零工作经验。课程项目做过校园问答助手。我访谈了8名同学，用SQL整理了60条问题，画了原型，没上线。我喜欢琢磨大家为什么问，写模型训练代码却挺吃力。AI产品助理和算法工程师，该先试哪个？给我一个这周就能验证的办法，用150字以内说清理由和做法。')
        else:
            say('求职定位','我在北京做了2年客服产品，本科学历，目标明确，下一份想做AI产品经理。我会用Axure画原型、写需求，负责过知识库检索改版，跟客服整理过80条答非所问的工单，参与过问答模型灰度评测，没有负责训练，也没拿到上线收益。先不列具体职位，这段经历要转 AI 产品还差什么证据？给一个我现在可以做的练习，150字以内。')
        results=call('/api/v1/jobs/search',dict(user_id=uid,query="AI产品",city=city,years_experience=years,limit=20),token)
        matches=[j for j in results['jobs'] if j.get("verified_source") and listing in (j.get("url") or "")]
        if not matches:
            emit(i,stage='empty',count=len(results['jobs']))
            raise RuntimeError("Chosen public posting not present")
        job=matches[0]
        fields={k:job.get(k) for k in ("title","company","location","summary","requirements","jd_description","retrieved_at","source")}
        fields.update(source_url=job["url"])
        saved=call('/api/v1/workspace/jobs',dict(fields,user_id=uid,status="saved"),token)
        assert saved["job"]["title"]==job["title"]
        emit(i,stage='岗位匹配',job=fields,count=len(results['jobs']),saved=True)
        jd='。'.join(t.rstrip('。') for t in [job['title'],job.get('jd_description') or job['summary'],job.get('requirements')] if t)
        say('匹配判断','我刚保存了这个岗位。'+jd+'。结合刚才的经历，最有把握的一点和最大的差距分别是什么？值得投吗？用三句话告诉我。')
        if i==0:
            say('简历辅导','我把校园项目写成了“参与开发校园问答助手”。请结合这份岗位改成一条能直接写进简历的项目经历，别把课程项目写成实习，也不要虚构效果。只要一条成稿，100字以内。')
            say('面试练习','面试官追问“你怎么知道问答助手有没有用”，我只说得出看点赞率。能用那60条问题示范一下怎么回答吗？分清我已经做的和打算做的，120字以内。')
        else:
            say('面试辅导','我还没做工单归因。如果面试官问“换成更强的模型就能解决答非所问吗”，怎么用那80条工单讲清我的判断？给一段能说出口的回答，不编效果数字，180字以内。')
            say('入职第一周','假设我入职了一家做智能客服的公司，第一周负责人让我把机器人答非所问的问题降下来，没给指标，我还没看到新公司的会话数据。周五前该交什么？给我一个具体交付物和一句找负责人对齐的话。请控制在200字以内。')
            say('情绪支持','接着这个入职情境，今天开会同事说“这也算AI产品方案？”我回家后一直在想这句话，怕自己根本不配做这个岗位。现在不想再听任务清单，能先陪我聊聊吗？')
    finally:
        call('/api/v1/account',{'user_id':uid,'confirmation':'DELETE'},token,'DELETE')
        emit(i,stage='cleaned')

if __name__ == '__main__':
    for _ in range(62):
        if call('/health').get('release_sha')==EXPECTED:
            break
        time.sleep(18)
    info=call('/ready')
    assert info.get('release_sha')==EXPECTED
    assert info['llm']['online'] and not info['mock_mode'] and info['state']['online']
    print("PINCO_READY",info['release_sha'],info['state'].get('market_version'),info['state'].get('market_records'))
    assert info['state'].get('market_version')=='2026-12-28.v2'
    with ThreadPoolExecutor(2) as pool:
        list(pool.map(journey,[0,1]))
