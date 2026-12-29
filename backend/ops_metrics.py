"""Strict, read-only operator projections for Pinco. No raw user content."""
from datetime import datetime, timedelta, timezone
import hashlib

TASK_TYPES = ('job_recommendation', 'jd_resume')
TASK_STATUS = ('awaiting_input','awaiting_confirmation','running','completed','no_results','failed','cancelled','superseded')
OUTCOMES = ('met','partial','empty')
STAGES = ('record_only','started','progressed','feedback','unknown')
BOOKING_STATUS = ('intent_submitted','confirmed','completed','cancelled','rejected')
APPLICATION_STATUS = ('pending','changes_requested','approved','rejected')
REPORT_STATUS = ('pending','resolved','dismissed')


def enum(value, allowed):
    return value if isinstance(value,str) and value in allowed else 'unknown'


def rows(owner,key):
    value=owner.get(key,[])
    return value if isinstance(value,list) and all(isinstance(x,dict) for x in value) else None


def counts(items,key,allowed):
    if items is None: return None
    result={label:0 for label in (*allowed,'unknown')}
    for item in items: result[enum(item.get(key),allowed)]+=1
    return result


def stamp(value,now):
    if not isinstance(value,str) or 'T' not in value or len(value)>64:
        return None
    try:
        dt=datetime.fromisoformat(value.replace('Z','+00:00'))
        dt=dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)
        return dt if dt<=now else None
    except (ValueError,OverflowError):
        return None


def day(value,now):
    dt=stamp(value,now)
    return (dt+timedelta(hours=8)).date().isoformat() if dt else None


def has_evidence_material(job):
    m=job.get('materials')
    if not isinstance(m,dict) or not m.get('generated_at') or m.get('user_edited'):
        return False
    bullets=m.get('resume_bullets');links=m.get('bullet_evidence_ids');evidence=m.get('evidence_ids')
    return (isinstance(bullets,list) and bool(bullets)
            and isinstance(links,list) and len(links)==len(bullets)
            and isinstance(evidence,list)
            and all(isinstance(x,str) and x and x in evidence for x in links)
            and all(isinstance(x,str) and x.strip() for x in bullets))


def build(state,now,page=1,page_size=20,stage='',status='',date_from=None,date_to=None,include_rows=True):
    users=state.get('users')
    if not isinstance(users,dict) or any(not isinstance(k,str) or not isinstance(v,dict) for k,v in users.items()):
        raise ValueError('user records unavailable')
    feedback=rows(state,'pilot_feedback')
    latest={}
    if feedback is not None:
        for item in feedback:
            uid=item.get('user_id')
            if not isinstance(uid,str) or uid not in users: continue
            t=stamp(item.get('updated_at') or item.get('created_at'),now)
            old=latest.get(uid)
            if old is None or (t is not None and (old[0] is None or t>=old[0])):
                latest[uid]=(t,item)
    bookings=rows(state,'expert_bookings')
    booked={}
    if bookings is not None:
        for item in bookings:
            uid=item.get('user_id')
            if isinstance(uid,str) and uid in users:
                booked.setdefault(uid,[]).append(item)
    records=[]
    recent_starts=0
    recent_task_accounts=0
    for uid,user in users.items():
        p=user.get('profile');p=p if isinstance(p,dict) else {}
        tasks=rows(user,'agent_tasks');jobs=rows(user,'jobs');interviews=rows(user,'interview_sessions')
        success=None if tasks is None else sum(t.get('status')=='completed' and t.get('outcome')=='met' for t in tasks)
        partial=None if tasks is None else sum(t.get('status')=='completed' and t.get('outcome')=='partial' for t in tasks)
        saved=None if jobs is None else len(jobs)
        material=None if jobs is None else sum(has_evidence_material(j) for j in jobs)
        practice=None if interviews is None else sum(i.get('status')=='completed' and isinstance(i.get('report'),dict) and bool(i['report']) for i in interviews)
        given=None if feedback is None else uid in latest
        progress=(success,saved,material,practice)
        phase='feedback' if given else 'progressed' if any(x for x in progress if x is not None) else 'started' if tasks else 'unknown' if None in (*progress,given) else 'record_only'
        newest=max(tasks or [],key=lambda t:stamp(t.get('updated_at'),now) or datetime.min.replace(tzinfo=timezone.utc),default=None)
        task=None if newest is None else {'type':enum(newest.get('type'),TASK_TYPES),'status':enum(newest.get('status'),TASK_STATUS),'outcome':enum(newest.get('outcome'),OUTCOMES),'updated_day':day(newest.get('updated_at'),now)}
        recent_start=stamp(p.get('last_seen_at'),now)
        recent_starts+=bool(recent_start and recent_start>=now-timedelta(days=7))
        recent_task_accounts+=any((at:=stamp(t.get('updated_at'),now)) and at>=now-timedelta(days=7) for t in tasks or [])
        # Existing operator event reference; explicitly pseudonymous, not anonymous.
        records.append({'user_ref':hashlib.sha256(uid.encode()).hexdigest()[:10],
            'registered_day':day(p.get('created_at'),now),'last_started_day':day(p.get('last_seen_at'),now),
            'stage':phase,'latest_task':task,'task_counts':counts(tasks,'status',TASK_STATUS),
            'successful_tasks':success,'partial_tasks':partial,'saved_jobs':saved,
            'evidence_linked_materials':material,'completed_practices':practice,
            'booking_counts':counts(booked.get(uid,[]),'status_code',BOOKING_STATUS) if bookings is not None else None,
            'feedback_submitted':given})
    filtered=[x for x in records if (not stage or x['stage']==stage)
              and (not status or (x['latest_task'] or {}).get('status')==status)
              and (not date_from or (x['registered_day'] is not None and x['registered_day']>=date_from))
              and (not date_to or (x['registered_day'] is not None and x['registered_day']<=date_to))]
    filtered.sort(key=lambda x:(x['last_started_day'] or '',x['user_ref']),reverse=True)
    task_known=[r for r in records if r['task_counts'] is not None]
    task_count=sum(sum(r['task_counts'].values()) for r in task_known)
    completed_count=sum(r['task_counts']['completed'] for r in task_known)
    task_quality={'task_count':task_count,'completion_rate':round(completed_count/task_count,4) if task_count else None,
                  'completed':completed_count,'failed':sum(r['task_counts']['failed'] for r in task_known),
                  'no_results':sum(r['task_counts']['no_results'] for r in task_known),
                  'known_accounts':len(task_known)}
    responses=None if feedback is None else len(latest)
    intents=None if feedback is None else counts([item for _,item in latest.values()],'return_intent',('yes','unsure','no'))
    data={'generated_at':now.isoformat(),'account_count':len(records),'recent_started_accounts':recent_starts,
          'recent_task_updated_accounts':recent_task_accounts,'window_days':7,
          'accounts_with_tasks':sum(x['latest_task'] is not None for x in records),
          'task_count_known_accounts':sum(x['successful_tasks'] is not None for x in records),
          'accounts_with_met_task':sum((x['successful_tasks'] or 0)>0 for x in records),
          'accounts_with_progress':sum(any((x[k] or 0)>0 for k in ('successful_tasks','saved_jobs','evidence_linked_materials','completed_practices')) for x in records),
          'feedback':{'responses':responses,'return_intents':intents},'task_quality':task_quality,
          'stage_counts':counts(records,'stage',STAGES[:-1]),
          'total':len(filtered),'page':page,'page_size':page_size,
          'note':'当前保留账户记录，可能包含测试、运营与设备账户，不代表独立真人或首批试用者。用户编号是既有假名化引用；不用于联系。北京时间日期；最近启动仅bootstrap记录。任务每账户最多保留30，岗位/练习为当前保留记录；材料仅指存在逐条证据引用的生成材料，不代表独立真实性核验。反馈为当前账户最近一份。'}
    if include_rows:
        data['users']=filtered[(page-1)*page_size:page*page_size]
    return data


def business(state):
    experts=rows(state,'experts'); applications=rows(state,'expert_applications')
    bookings=rows(state,'expert_bookings');reports=rows(state,'community_reports')
    return {'expert_profiles':None if experts is None else len(experts),
            'bound_approved_non_demo_experts':None if experts is None else sum(bool(e.get('owner_user_id')) and not e.get('is_demo') and e.get('status')=='approved' for e in experts),
            'applications':counts(applications,'status',APPLICATION_STATUS),
            'bookings':counts(bookings,'status_code',BOOKING_STATUS),
            'reports':counts(reports,'status',REPORT_STATUS)}


# Only fixed labels and the first server timestamp for each milestone survive.
PILOT_CHANNELS = ('xhs', 'woshipm', 'wechat', 'referral', 'unknown')
MILESTONES = ('entered', 'started', 'completed', 'feedback', 'saved')


def pilot_entry(user, platform, client_env, source, at):
    eligible = (platform == 'weapp' and client_env == 'release'
                and user['profile'].get('wechat_bound') is True)
    path = user.get('pilot_path')
    if eligible and not isinstance(path, dict):
        path = user['pilot_path'] = {'entered': at, 'channel': enum(source, PILOT_CHANNELS)}
    if isinstance(path, dict):
        path['active'] = eligible


def pilot_step(user, step, at, kind=None, created=None):
    path = user.get('pilot_path')
    if not isinstance(path, dict) or path.get('active') is not True:
        return
    if step in ('started', 'completed'):
        if kind not in (*TASK_TYPES, 'interview'):
            return
        # All three timestamps are produced by the server in UTC.
        if not isinstance(created, str) or not isinstance(path.get('entered'), str) or not path['entered'] <= created <= at:
            return
        path.setdefault('started', created)
        if step == 'completed' and 'completed' not in path:
            path.update(completed=at, first_task=kind)
    elif step == 'saved' or (step == 'feedback' and 'completed' in path):
        path.setdefault(step, at)


def pilot_task(user, task):
    if task.get('status') in ('cancelled', 'superseded'):
        return
    met = task.get('status') == 'completed' and task.get('outcome') == 'met'
    pilot_step(user, 'completed' if met else 'started', task.get('updated_at'),
               task.get('type'), task.get('created_at'))


def pilot_summary(state, now):
    def empty():
        return dict.fromkeys(MILESTONES, 0)

    channels = {name: empty() for name in PILOT_CHANNELS}
    total, today = empty(), empty()
    today_sh = day(now.isoformat(), now)
    goals = dict.fromkeys((*TASK_TYPES, 'interview'), 0)
    searches = dict.fromkeys(('met', 'partial', 'no_results', 'failed', 'unknown'), 0)
    for user in state['users'].values():
        path = user.get('pilot_path')
        if not isinstance(path, dict) or (user.get('profile') or {}).get('wechat_bound') is not True:
            continue
        start = stamp(path.get('entered'), now)
        if not start:
            continue
        source = channels[enum(path.get('channel'), PILOT_CHANNELS)]
        prev = start
        for step in MILESTONES:
            moment = stamp(path.get(step), now)
            if step == 'saved':
                prev = start
            if not moment or not prev or moment < prev:
                prev = None
                continue
            if step == 'completed':
                kind = path.get('first_task')
                if kind not in (*TASK_TYPES, 'interview'):
                    prev = None
                    continue
                goals[kind] += 1
            prev = moment
            total[step] += 1
            source[step] += 1
            today[step] += int(day(path[step], now) == today_sh)
        for task in rows(user, 'agent_tasks') or []:
            created, updated = stamp(task.get('created_at'), now), stamp(task.get('updated_at'), now)
            if (task.get('type') != 'job_recommendation' or not created or created < start
                    or not updated or updated < max(created, now - timedelta(days=7))):
                continue
            status = task.get('status')
            if status in ('failed', 'no_results'):
                searches[status] += 1
            elif status == 'completed':
                searches[enum(task.get('outcome'), ('met', 'partial'))] += 1
    for group in [total, *channels.values()]:
        group['rate'] = group['completed'] / group['entered'] if group['entered'] else None
    return {'day': today_sh, 'total': total, 'today': today, 'channels': channels,
            'first_task': goals, 'recommendations_7d': searches}
