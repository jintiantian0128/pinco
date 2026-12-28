const {chromium} = require("playwright-core")
const fs=require('node:fs'),assert=require('node:assert/strict'),exec=require('node:child_process').execFileSync
const {pathToFileURL}=require('node:url')
const json=file=>JSON.parse(fs.readFileSync(file,'utf8'))

async function build(){
 const browser=await chromium.launch({executablePath:process.env.CHROME,headless:true})
 const page=await browser.newPage({viewport:{width:1080,height:1440},deviceScaleFactor:1})
 for(let k=1;k<=2;k++){
    const cards=json('c'+k+'.json'),n=cards.length,movies=[],primary=k===1?'#5839ac':'#19574d',light=k===1?'#f5f2fb':'#f3f6ee',lemon=k===1?'#fee499':'#d5f077',soft=k===1?'#ebe7ff':'#dcf2e6'
    let seconds=0
    for(let i=0;i<n;i++){
      const stub='show'+k+'-'+String(i).padStart(2,'0'),item=cards[i],bg=i?light:primary,accent=i?primary:lemon
      await page.setContent('<!doctype html><html lang=zh-CN><meta charset=utf-8><style>'+
        '*{box-sizing:border-box;margin:0}body{background:'+bg+';color:'+(i?'#211e33':'white')+';font-family:"Noto Sans CJK SC",sans-serif;padding:58px 66px;width:1080px;height:1440px;font-weight:600}header,footer,.bar{display:flex;justify-content:space-between;align-items:center}header{font-size:32px}header span{font:800 60px Arial,sans-serif;letter-spacing:-3px}.bar{gap:8px;margin:28px 0 66px}.bar b{height:9px;flex:1;background:'+accent+';border-radius:5px}label{font-size:40px;font-weight:700;color:'+accent+'}h1{font-weight:800;font-size:'+(i?65:99)+'px;margin:'+(i?'20px 0 38px':'53px 0 74px')+';line-height:1.35;letter-spacing:-2px;white-space:pre-line}section{border-radius:40px;padding:32px 44px;background:white;color:#201933}#user{background:'+(i?soft:'white')+';padding:'+(i?'28px 44px':'42px 44px')+'}h3{font-size:34px;margin-bottom:10px;color:'+primary+'}p{line-height:1.53;font-size:'+(i?40:48)+'px;white-space:pre-wrap}#response{margin-top:38px;min-height:508px}#response h3{font:800 48px Arial,sans-serif;letter-spacing:-1px;margin-bottom:28px}#answer{font-size:42px;line-height:1.57}#note{font-size:30px;color:'+accent+';position:absolute;top:1266px;left:66px;right:66px;line-height:1.6}footer{position:absolute;left:66px;right:66px;top:1350px;font-size:26px}#trail{font-size:35px;color:'+lemon+';margin-top:53px}</style>'+
        '<header><span>Pinco</span>'+(k===1?'01　/　应届求职':'02　/　在职转型')+'</header><div class=bar>'+cards.map((_,j)=>'<b style="opacity:'+(j<=i?1:0.22)+'"></b>').join('')+'</div><label id=label></label><h1 id=title></h1><section id=user><h3>'+(i?'我':'求职者')+'</h3><p id=ask></p></section>'+
        (i?'<section id=response><h3>Pinco</h3><p id=answer></p></section><div id=note></div>':'<div id=trail></div>')+
        '<footer><span>模拟人物与情境　·　Pinco 实测节选　·　2026.12</span><b>0'+(i+1)+' / 0'+n+'</b></footer></html>')
      let result=await page.evaluate(async({item,i})=>{
        const get=id=>document.getElementById(id)
        for(const key of Object.keys(item))if(get(key))get(key).textContent=item[key]
        if(!i)get('trail').textContent=item.answer
        await document.fonts.ready
        const bottom=id=>get(id).getBoundingClientRect().bottom
        function shrink(id,min,cond){let el=get(id),size=parseFloat(getComputedStyle(el).fontSize)
          while(cond()&&size>min)el.style.fontSize=(--size)+'px'
          if(cond()) throw Error('Overflow in '+id+' '+item.label)
          return size}
        const h=shrink('title',54,()=>get('title').offsetHeight>(i?95:275))
        if(i){
          shrink('ask',35,()=>bottom('user')>700)
          let a=shrink('answer',35,()=>bottom('response')>1250)
          shrink('note',27,()=>bottom('note')>1330)
          if(document.documentElement.scrollWidth>1080)throw Error('Too wide')
          return [h,a,bottom('response')]
        }
        if(bottom('trail')>1310||document.documentElement.scrollWidth>1080)throw Error('Cover too big')
        return [h,bottom('trail')]
      },{item,i})
      console.log('layout',stub,result)
      await page.screenshot({path:stub+'.png'})
      let d=i?Math.max(10,Math.min(18,Math.ceil((item.title+item.ask+item.answer).length/8))):7
      seconds+=d
      exec('ffmpeg',['-loglevel','error','-y','-loop','1','-framerate','24','-i',stub+'.png','-f','lavfi','-i','color=c=0x'+accent.slice(1)+':s=1080x10:r=24','-t',String(d),'-filter_complex',"[0:v][1:v]overlay=x='-1080+1080*t/"+d+"':y=1430,fade=t=in:st=0:d=0.17:color=0x"+bg.slice(1)+",fade=t=out:st="+(d-0.17)+":d=0.17:color=0x"+bg.slice(1)+",format=yuv420p",'-c:v','libx264','-threads','3','-preset','veryfast','-crf','17','-an',stub+'.mp4'])
      movies.push("file '"+stub+".mp4'")
    }
    fs.writeFileSync('parts.txt',movies.join('\n')+'\n')
    let file='out/'+(k===1?'Pinco-01-零经验求职.mp4':'Pinco-02-AI产品转型.mp4')
    exec('ffmpeg',['-v','error','-y','-f','concat','-safe','0','-i','parts.txt','-c','copy','-movflags','+faststart',file])
    let stream=JSON.parse(exec('ffprobe',['-v','error','-of','json','-show_entries','stream=width,height,codec_name,duration,nb_frames',file]).toString()).streams[0]
    console.log('video',stream)
    assert.deepEqual([stream.width,stream.height,stream.codec_name,+stream.nb_frames],[1080,1440,'h264',seconds*24])
    exec('ffmpeg',['-v','error','-xerror','-i',file,'-f','null','-'])
 }
 exec('python3',['pack.py'],{stdio:'inherit'})
 const rows=json('rows.json')
 for(const width of [320,390,800]){
    await page.setViewportSize({width,height:800})
    await page.goto(pathToFileURL(process.cwd()+'/out/Pinco-完整对话演示.html').href)
    for(const k of [0,1,0]){
        await page.locator('nav label').nth(k).click()
        assert.equal(await page.locator('article:visible').count(),1)
        assert.equal(await page.locator('#c'+k+' section:visible').count(),5+k)
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width)
        for(const r of rows.filter(r=>r.case===k&&r.answer)){
          const copy=await page.locator('#c'+k).textContent()
          assert(copy.includes(r.prompt)&&copy.includes(r.answer.replaceAll('**','')))
        }
        assert.equal(await page.locator('#c'+k+' .job a').getAttribute('href'),rows.find(r=>r.case===k&&r.job).job.source_url)
    }
    console.log('PASS original prompts, responses, source links and profile switching at width',width)
 }
 await browser.close()
}
build().catch(e=>{console.error(e);process.exit(1)})