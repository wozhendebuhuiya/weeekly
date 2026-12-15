import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {browserCommand,compactChange,scan} from '../server.mjs'
import {execFileSync} from 'node:child_process'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {webcrypto} from 'node:crypto'

// 运行和下载版相同的内联脚本。存储、剪贴板、模型请求都在内存中。
const script=readFileSync(new URL('../weeekly.html',import.meta.url),'utf8').split('<script>')[1].split('</script>')[0]
const report=(text,day='2026-05-10',use=true)=>({day,text,use})
const commit=(id,change)=>({id,text:'项目 · '+id+' 更新',change,use:true})
function app({history=[],notes='',list=[],states={},result='',...settings}={},indexedDB){
 const elements={},storage=new Map(),calls=[]
 const get=id=>elements[id]??={value:'',showModal(){this.open=true},close(){this.open=false},scrollIntoView(){}}
 const draft={notes,list,states,result}
 storage.set('weeekly-v1',JSON.stringify({history,drafts:{'2026-05-11_2026-05-17':draft},...settings}))
 const ctx={URL,AbortSignal,indexedDB,crypto:webcrypto,TextEncoder,TextDecoder,location:{protocol:'http:'},window:{addEventListener(){}},document:{getElementById:get,querySelectorAll:()=>[]},
  localStorage:{getItem:k=>storage.get(k)??'1',setItem:(k,v)=>storage.set(k,v)},
  navigator:{clipboard:{writeText:async p=>{ctx.copied=p}}},setTimeout(){},clearTimeout(){},
  fetch:async(url,options)=>{calls.push(JSON.parse(options.body));return {ok:true,json:async()=>({choices:[{message:{content:'新版本'}}]})}}}
 const api=runInNewContext(script+"\nloadWeek('2026-05-11','2026-05-17'); ({build,writingEvidence,priorities,materials,backupData,ai})",ctx)
 return {...api,get,calls,ctx,storage}
}

test('启用的旧文才参与参考，保存的偏好与已勾选记录保留',()=>{
 const a=app({history:[report('未来内容','2026-05-18'),report('未启用内容','2026-05-09',false),report('原文样本')],
  pref:'简明扼要',list:[{use:false,text:'取消选择'},{use:true,text:'核对账单'}]})
 const p=a.build()
 for(const s of ['原文样本','简明扼要','核对账单'])assert.ok(p.includes(s))
 assert.doesNotMatch(p,/未来内容|未启用内容|取消选择/)
})

test('旧版备份的核对结果仍生效，未核对的计划不能独立生成周报',()=>{
 const history=[report('本期记录\n下周任务:\n1. 搬迁\n2. 招聘\n3. 复盘\n问题与其它:')]
 assert.equal(app({history}).build(),'')
 const a=app({history,states:{'2026-05-10|搬迁':'完成一半','2026-05-10|招聘':'不写入'}})
 assert.equal(a.priorities().length,3)
 assert.match(a.build(),/完成一半/)
 assert.match(a.build(),/排除[^\n]*\n.*招聘/)
})

test('技术型样本、自然段及百分比沿用各自原文，画像不跨样本复用',()=>{
 for(const style of ['优化索引，调整分页查询条件。','- 采购进度 65%','按项目整理\n运营组：校对公告']){
  const p=app({history:[report(style)],notes:'开会确认需求',profile:'过期画像',profileKey:'旧'}).build()
  assert.ok(p.includes(style))
  assert.doesNotMatch(p,/过期画像/)
 }
})

test('分栏观察不把工作状态套到下周计划，也不强加给自然段',()=>{
 const a=app()
 const evidence=a.writingEvidence(['上架','试用'].map(task=>report('本周：\n1. '+task+'（已完成）\n下周：\n跟进反馈\n风险：\n-')))
 assert.match(evidence[0],/2\/2 行以括号内容收尾.*已完成/)
 assert.doesNotMatch(evidence[1],/已完成/)
 assert.match(evidence[2],/2 篇留空/)
 assert.doesNotMatch(a.writingEvidence([report('完成会务筹备。')]).join(''),/括号|百分比/)
})

test('多人成果与 Git 同时输入，已确认进度优先，复制和生成的材料一致',async()=>{
 const history=[report('下周任务：\n整体验收')]
 const notes='甲：页面完成\n乙：验收受阻\n下周再测'
 const a=app({history,notes,list:[commit('abc','修正显示')],states:{'2026-05-10|整体验收':'等待环境'}})
 const p=a.build()
 for(const part of [notes,'修正显示','等待环境','不以局部完成推断整体完成','跨来源重复','上周计划只供匹配'])assert.ok(p.includes(part))
 a.get('prompt').onclick()
 assert.equal(a.ctx.copied,p)
 assert.equal(a.get('modal').open,undefined)
 a.get('generate').onclick()
 assert.match(a.get('modal').innerHTML,/查看并编辑提示词/)
 assert.doesNotMatch(a.get('modal').innerHTML,/核对上周计划/)
 a.get('checkPlan').onclick()
 assert.match(a.get('modal').innerHTML,/等待环境/)
})

test('新用户无历史可生成，确认前零请求，编辑提示词只发一次，保存草稿',async()=>{
 const a=app({notes:'预订会场',url:'https://example.invalid/v1',model:'test'})
 a.get('generate').onclick()
 assert.equal(a.calls.length,0)
 assert.match(a.get('modal').innerHTML,/工作记录 4 字/)
 assert.doesNotMatch(a.get('modal').innerHTML,/核对上周计划|<details open/)
 a.get('request').value='本次改写'
 await a.get('send').onclick()
 assert.equal(a.calls.length,1)
 assert.equal(a.calls[0].messages[0].content,'本次改写')
 assert.equal(JSON.parse(a.storage.get('weeekly-v1')).drafts['2026-05-11_2026-05-17'].result,'新版本')
})

test('重新生成后可取消替换，原稿不丢失',async()=>{
 const a=app({notes:'测试记录',result:'保留这篇',url:'https://example.invalid',model:'test'})
 a.get('generate').onclick()
 a.get('request').value=a.build()
 await a.get('send').onclick()
 assert.match(a.get('modal').innerHTML,/对比两版草稿/)
 a.get('cancel').onclick()
 assert.equal(a.get('result').value,'保留这篇')
})

test('旧版自定义根地址继续使用原来的 Chat Completions 路由',()=>{
 const a=app({url:'http://localhost:8000',model:'demo'})
 const saved=JSON.parse(a.storage.get('weeekly-v1'))
 assert.equal(saved.url,'http://localhost:8000/chat/completions')
 assert.equal(saved.provider,'chat')
})

test('设置只持久化模型配置，更换主机清空旧密钥',()=>{
 const a=app()
 a.get('settings').onclick()
 const set=(id,value)=>{const el=a.get(id);el.value=value;el.oninput?.()}
 set('provider','ollama')
 set('url','http://localhost:11434')
 set('model','test')
 set('key','in-memory-example')
 a.get('set').onclick()
 const data=a.storage.get('weeekly-v1')
 assert.equal(JSON.parse(data).provider,'ollama')
 assert.ok(!data.includes('in-memory-example'))
 a.get('settings').onclick()
 assert.equal(a.get('key').value,'in-memory-example')
 set('url','http://10.1.1.20:11434')
 assert.equal(a.get('key').value,'')
})

test('自选加密持久化，重启可用，备份不包含，地址变化不复用，取消后删除',async()=>{
 const records=new Map()
 const store={
  put(value,id){records.set(id,structuredClone(value));return {}},
  get(id){return {result:records.get(id)}},
  delete(id){records.delete(id);return {}}
 }
 const indexedDB={open(){
  const open={result:{close(){},transaction(){
   const tx={objectStore:()=>store}
   queueMicrotask(()=>tx.oncomplete())
   return tx
  }}}
  queueMicrotask(()=>open.onsuccess())
  return open
 }}
 const a=app({},indexedDB)
 await a.get('settings').onclick()
 const setup={provider:'chat',url:'https://example.invalid/v1',model:'demo',key:'test-only',rememberKey:true}
 function fill(page){
  for(const name of ['provider','url','model'])page.get(name).value=setup[name]
 }
 fill(a)
 a.get('key').value=setup.key
 a.get('rememberKey').checked=true
 await a.get('set').onclick()
 const data=a.storage.get('weeekly-v1')
 assert.equal(JSON.parse(data).rememberKey,true)
 assert.equal(records.get('current').wrappingKey.extractable,false)
 assert.ok(!data.includes(setup.key))
 assert.doesNotMatch(JSON.stringify(a.backupData()),/test-only|rememberKey|wrappingKey/)
 const b=app(JSON.parse(data),indexedDB)
 let auth
 b.ctx.fetch=async(_,options)=>{auth=options.headers.Authorization;return {ok:true,json:async()=>({choices:[{message:{content:'ok'}}]})}}
 await b.ai('test')
 assert.equal(auth,'Bearer '+setup.key)
 const moved=app({...JSON.parse(data),url:'https://other.invalid/v1'},indexedDB)
 await assert.rejects(moved.ai('test'),/无法读取/)
 assert.equal(moved.calls.length,0)
 await b.get('settings').onclick()
 assert.equal(b.get('rememberKey').checked,true)
 fill(b)
 b.get('rememberKey').checked=false
 await b.get('set').onclick()
 assert.equal(records.size,0)
 const c=app(JSON.parse(b.storage.get('weeekly-v1')),indexedDB)
 await c.get('settings').onclick()
 assert.equal(c.get('key').value,'')
})

test('加密存储不可用时提示用户，不降级为明文保存',async()=>{
 const a=app()
 await a.get('settings').onclick()
 a.get('url').value='https://example.invalid/v1'
 a.get('provider').value='chat'
 a.get('key').value='test-only'
 a.get('rememberKey').checked=true
 await a.get('set').onclick()
 assert.match(a.get('apiStatus').textContent,/无法加密保存/)
 assert.equal(a.get('modal').open,true)
 assert.ok(!a.storage.get('weeekly-v1').includes('test-only'))
})

test('网关确认框仅在需要时显示，确认后可空模型保存，切换地址撤销确认',()=>{
 const a=app(),get=a.get
 get('settings').onclick()
 get('provider').value='claude'
 get('model').value=''
 const origin='http://203.0.113.7:8081'
 get('url').value=origin+'/gateway/proxy/demo'
 get('url').oninput()
 assert.equal(get('httpChoice').hidden,false)
 assert.match(get('routeHint').textContent,/\/gateway\/proxy\/demo\/v1\/messages/)
 get('set').onclick()
 assert.equal(get('modal').open,true)
 assert.match(get('apiStatus').textContent,/勾选/)
 get('trustHttp').checked=true
 get('set').onclick()
 assert.equal(get('modal').open,false)
 const saved=JSON.parse(a.storage.get('weeekly-v1'))
 assert.equal(saved.httpOrigin,origin)
 assert.equal(saved.url,get('url').value)
 get('settings').onclick()
 assert.ok(get('trustHttp').checked)
 get('url').value=origin+'0/gateway/proxy/demo'
 get('url').oninput()
 assert.equal(get('trustHttp').checked,false)
 get('url').value='http://172.16.0.1:8081'
 get('url').oninput()
 assert.equal(get('httpChoice').hidden,true)
})

test('Git 材料按预算分配，保留全部标题、短变更与首尾内容',()=>{
 const list=[commit('short','重点改动'),...Array.from({length:100},(_,i)=>commit('id'+i,'开头'+'a'.repeat(3000)+'结尾'))]
 const {git}=app({list}).materials()
 assert.ok(git.shortened)
 assert.ok(git.text.length<=24000+list.reduce((sum,x)=>sum+x.text.length+3,0))
 assert.match(git.text,/重点改动/)
 assert.equal(git.text.match(/开头/g).length,100)
 assert.equal(git.text.match(/结尾/g).length,100)
 assert.ok(list.every(x=>git.text.includes(x.text)))
})

test('跨文件采样保留最后的业务改动，短变更原样保留',()=>{
 const raw='diff --git a/one b/one\n@@ -1 +1 @@\n'+'+import helper\n'.repeat(800)+'+saveOrder()\ndiff --git a/two b/two\n+confirmOrder()'
 const result=compactChange(raw,true)
 assert.ok(result.length<=3500)
 assert.match(result,/one\n\+saveOrder\(\)\ntwo\n\+confirmOrder/)
 assert.equal(compactChange('short',true),'short')
 assert.ok(compactChange('a'.repeat(5000),false).length<=3500)
})

test('旧版 Git 明细仅在组装请求时去掉冗余路径和索引',()=>{
 const raw='diff --git a/example.js b/example.js\nindex 123..456 100644\n--- a/example.js\n+++ b/example.js\n@@ -1 +1 @@ function edit()\n-old()\n+updated()'
 const a=app({list:[commit('1',raw)]})
 assert.equal(a.materials().git.text,'项目 · 1 更新\n文件 example.js\nfunction edit()\n-old()\n+updated()')
 assert.equal(JSON.parse(a.storage.get('weeekly-v1')).drafts['2026-05-11_2026-05-17'].list[0].change,raw)
})

test('跨平台启动脚本使用统一服务地址，Unix 脚本使用 LF 换行',()=>{
 const url='http://127.0.0.1:43871'
 assert.deepEqual(browserCommand('linux'),['xdg-open',[url]])
 assert.deepEqual(browserCommand('darwin'),['open',[url]])
 assert.equal(browserCommand('win32')[0],'powershell.exe')
 assert.ok(browserCommand('win32')[1].at(-1).includes(url))
 const file=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8')
 assert.ok(!file('Start.command').includes('\r'))
 for(const name of ['Start.command','Start.cmd'])assert.match(file(name),/node server\.mjs --open/)
})

test('本地 Git 扫描按日期和作者过滤，兼容摘要、深度模式及排除项',async t=>{
 const path=mkdtempSync(join(tmpdir(),'weeekly-test-'))
 t.after(()=>rmSync(path,{recursive:true,force:true}))
 const git=(...args)=>execFileSync('git',args,{cwd:path,windowsHide:true,env:{...process.env,
  GIT_AUTHOR_NAME:'Tester',GIT_AUTHOR_EMAIL:'test@example.invalid',GIT_COMMITTER_NAME:'Tester',GIT_COMMITTER_EMAIL:'test@example.invalid',
  GIT_AUTHOR_DATE:'2026-05-13T12:00:00',GIT_COMMITTER_DATE:'2026-05-13T12:00:00'}})
 git('init','-q')
 writeFileSync(join(path,'report.js'),'export const title = "周报"')
 writeFileSync(join(path,'ignore.csv'),'ignored')
 git('add','.')
 git('-c','commit.gpgsign=false','commit','-qm','新增周报')
 const options={path,branches:[],authors:['Tester'],from:'2026-05-11',to:'2026-05-17',ignore:['*.csv']}
 const [deep]=await scan({...options,deep:true})
 assert.match(deep.change,/report.js.*[\s\S]*周报/)
 assert.doesNotMatch(deep.change,/ignore.csv/)
 const [stat]=await scan(options)
 assert.equal(stat.id,deep.id)
 assert.match(stat.change,/report.js/)
 assert.doesNotMatch(stat.change,/export const/)
 assert.deepEqual(await scan({...options,authors:['SomeoneElse']}),[])
 assert.deepEqual(await scan({...options,from:'2026-05-14'}),[])
})
