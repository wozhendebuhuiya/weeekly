import http from 'node:http'
import https from 'node:https'
import {BlockList,isIP} from 'node:net'
import {lookup} from 'node:dns'
import {execFile,execFileSync,spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {promisify} from 'node:util'
import {readFileSync} from 'node:fs'
import {isAbsolute,dirname,normalize} from 'node:path'
import {pathToFileURL} from 'node:url'
const host='127.0.0.1:43871'
const run=promisify(execFile)
async function pick(kind){
 const file=kind==='file'
 let command,args
 if(process.platform==='win32'){
  const script=`
  $ErrorActionPreference='Stop'
  [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
  Add-Type -AssemblyName System.Windows.Forms
  [System.Windows.Forms.Application]::EnableVisualStyles()
  $owner=New-Object System.Windows.Forms.Form
  $owner.ShowInTaskbar=$false
  $owner.TopMost=$true
  $owner.Opacity=0
  $owner.Show()
  ${file?`$dialog=New-Object System.Windows.Forms.OpenFileDialog
  $dialog.Title='选择 Git 仓库内的任意文件'`:`$dialog=New-Object System.Windows.Forms.FolderBrowserDialog
  $dialog.Description='选择 Git 仓库文件夹'
  $dialog.ShowNewFolderButton=$false`}
  try{
    if($dialog.ShowDialog($owner) -eq 'OK'){
      [Console]::Write($dialog.${file?'FileName':'SelectedPath'})
    }
  }finally{$dialog.Dispose();$owner.Dispose()}`
  command='powershell.exe'
  args=['-NoProfile','-STA','-Command',script]
 }else if(process.platform==='darwin'){
  command='osascript'
  args=['-e','POSIX path of (choose '+(file?'file':'folder')+')']
 }else{
  command='zenity'
  args=['--file-selection',...(file?[]:['--directory'])]
 }
 let result
 try{result=await run(command,args,{windowsHide:true,timeout:120000,encoding:'utf8'})}
 catch(e){
  if((command==='zenity'&&e.code===1&&!e.stderr)||(command==='osascript'&&e.stderr?.includes('-128')))return {}
  throw Error('无法打开系统选择窗口或已超时，请重试或手动填写路径')
 }
 const selected=result.stdout.trimEnd()
 return selected?scan({path:file?dirname(selected):selected}):{}
}
// 按本地日历日筛选提交时间，避免遇到日期倒序的提交时过早停止遍历。
function midnight(day){
 if(!/^\d{4}-\d{2}-\d{2}$/.test(day))throw Error('请选择有效日期')
 const [y,m,d]=day.split('-').map(Number)
 const date=new Date(y,m-1,d)
 if(date.getFullYear()!==y||date.getMonth()!==m-1||date.getDate()!==d)throw Error('请选择有效日期')
 return date
}
async function matchingCommits(path,selected,authors,from,to){
 const start=midnight(from),end=midnight(to)
 if(end<start)throw Error('结束日期不能早于开始日期')
 end.setDate(end.getDate()+1)
 const lower=start.getTime()/1000,upper=end.getTime()/1000
 const wanted=new Set(authors.map(a=>a.trim().toLowerCase()))
 const proc=spawn('git',['--no-pager','log','--no-merges','--format=%ct%x09%H%x09%an%x09%ae%x09%s',...selected,'--'],
  {cwd:path,windowsHide:true,timeout:60000,stdio:['ignore','pipe','pipe']})
 let error=''
 proc.stderr.setEncoding('utf8')
 proc.stderr.on('data',chunk=>{if(error.length<500)error+=chunk})
 const done=new Promise(resolve=>{
  proc.once('error',e=>{error=e.message;resolve(false)})
  proc.once('close',code=>resolve(code===0))
 })
 const matches=[]
 const lines=createInterface({input:proc.stdout,crlfDelay:Infinity})
 try{
  for await(const line of lines){
   const ts=Number(line.slice(0,line.indexOf('\t')))
   if(!Number.isFinite(ts)||ts<lower||ts>=upper)continue
   const [,id,name,mail,...msg]=line.split('\t')
   if(!mail||(!wanted.has(name.toLowerCase())&&!wanted.has(mail.toLowerCase())))continue
   matches.push({id,title:msg.join(' ')})
  }
  if(!await done)throw Error(proc.killed?'Git 扫描超时，请减少所选分支':error.trim().slice(0,220)||'读取 Git 提交失败')
  return matches
 }finally{
  lines.close()
  if(proc.exitCode===null&&!proc.killed)proc.kill()
 }
}
// 大提交先按文件分配额度，再从每个文件的不同位置挑选变更。
const changeLimit=3500
function sampleLines(lines,limit){
 const joined=lines.join('\n')
 if(joined.length<=limit)return joined
 if(limit<1)return ''
 // 先保留分散的代表行，避免一个超长行或首个代码块占满整段。
 const width=Math.min(160,Math.max(24,Math.floor(limit/4)))
 const clipped=lines.map(s=>s.length>width?s.slice(0,width-1)+'…':s)
 const slots=Math.max(1,Math.floor(limit/(width+1)))
 const result=new Set()
 const add=i=>{
  const size=clipped[i].length+(result.size?1:0)
  if(size<=limit&&!result.has(i)){result.add(i);limit-=size}
 }
 for(let k=0;k<slots;k++)add(Math.round(k*(lines.length-1)/Math.max(1,slots-1)))
 for(let i=0;i<lines.length&&limit>0;i++)add(i)
 return [...result].sort((a,b)=>a-b).map(i=>clipped[i]).join('\n')
}
export function compactChange(raw,deep){
 if(raw.length<=changeLimit)return raw
 const suffix='\n…变更已节选'
 const budget=changeLimit-suffix.length
 if(!deep)return sampleLines(raw.split('\n'),budget)+suffix
 const files=raw.split(/\n(?=diff --git )/).map(block=>{
  const [header,...lines]=block.split('\n')
  const name=header.replace(/^diff --git a\/(.+) b\/\1$/, '$1')
  const changes=lines.filter(line=>/^(?:[+-]\s*\S|@@|rename |Binary )/.test(line)&&!/^(\+\+\+ |--- )/.test(line))
  const focus=changes.filter(line=>!/^([+-]\s*(?:import |[{}();,]+\s*$)|@@[^@]+@@\s*$)/.test(line))
  const body=focus.length?focus:changes
  return {name,body,size:name.length+body.join('\n').length+1}
 })
 if(files.length*60>budget){
  return sampleLines(files.map(f=>f.name),budget)+suffix
 }
 let left=budget-files.length+1
 const parts=[]
 const order=files.map((_,i)=>i).sort((a,b)=>files[a].size-files[b].size)
 order.forEach((i,k)=>{
  const {name,body}=files[i]
  const max=Math.floor(left/(files.length-k))
  const label=name.length>max?'…'+name.slice(1-max):name
  const content=sampleLines(body,max-label.length-1)
  parts[i]=content?label+'\n'+content:label
  left-=parts[i].length
 })
 return parts.join('\n')+suffix
}
export async function scan({path,branches,authors,from,to,deep,ignore}){
 if(!isAbsolute(path)||/^[/\\]{2}/.test(path))throw Error('请填写本机仓库绝对路径')
 const git=(...args)=>execFileSync('git',['--no-pager','-c','core.quotePath=false',...args],{cwd:path,encoding:'utf8',timeout:12000,maxBuffer:12000000,windowsHide:true,stdio:['ignore','pipe','pipe']}).trim()
 try{path=normalize(git('rev-parse','--show-toplevel'))}
 catch(e){throw Error(e.code==='ENOENT'?'找不到 Git 或文件夹，请检查安装和路径':'无法识别仓库，请选择 Git 工作区或其中的文件')}
 const refs=git('for-each-ref','--format=%(refname)','refs/heads','refs/remotes').split('\n').filter(x=>x&&!x.endsWith('/HEAD'))
 let email=''
 try{email=git('config','user.email')}catch{}
 if(!from)return {refs,email,path}
 if(!authors.length)throw Error('请指定作者邮箱或姓名')
 const selected=branches.length?branches:refs
 if(!selected.length||selected.some(x=>!refs.includes(x)))throw Error('分支不存在，请重新配置')
 const commits=await matchingCommits(path,selected,authors,from,to)
 const items=[]
 const excludes=['.env*','*.pem','*.p12','*.key','*lock.json','*lock.yaml','yarn.lock','node_modules/**','dist/**','*.min.*','*.map','*.lock',...ignore].map(x=>':(exclude,icase)'+x)
 for(const {id,title} of commits){
 const change=git('show','--no-textconv','--no-ext-diff','--format=',...(deep?['--unified=1']:['--stat']),id,'--','.',...excludes)
 if(!change)continue
 if(items.length>=120)throw Error('单仓库超过 120 条提交，请缩短日期范围')
 items.push({id,title,change:compactChange(change,deep),hasDiff:!!deep})
 }
 return items
}
// HTTP 域名只连接实际解析到的本机或私网地址。直接使用已核对的结果发起请求。
const lan=new BlockList()
for(const [network,bits] of [['127.0.0.0',8],['10.0.0.0',8],['172.16.0.0',12],['192.168.0.0',16]])lan.addSubnet(network,bits)
lan.addAddress('::1','ipv6')
lan.addSubnet('fc00::',7,'ipv6')
export function isLocalIP(ip){
 const family=isIP(ip)
 return !!family&&lan.check(ip,family===6?'ipv6':'ipv4')
}
const privateOnly='HTTP 仅支持本机和局域网地址，公网接口请使用 HTTPS'
function localLookup(name,options,done){
 lookup(name,{all:true},(err,addresses)=>{
  if(err)return done(err)
  const allowed=addresses.filter(({address})=>isLocalIP(address))
  if(!allowed.length)return done(Error(privateOnly))
  if(options.all)return done(null,allowed)
  done(null,allowed[0].address,allowed[0].family)
 })
}
export function checkModelAddress(url,httpOrigin){
 const u=new URL(url),plain=u.protocol==='http:'
 if((!plain&&u.protocol!=='https:')||u.username||u.password||u.hash)throw Error('接口地址无效')
 const hostname=u.hostname.replace(/^\[|\]$/g,'')
 if(plain&&isIP(hostname)&&!isLocalIP(hostname)){
  const explicit=isIP(hostname)===4&&parseInt(hostname)>0&&parseInt(hostname)<224&&!hostname.startsWith('169.254.')&&httpOrigin===u.origin
  if(!explicit)throw Error(privateOnly)
 }
 return u
}
export async function modelRequest({url,method,headers={},body,httpOrigin}){
 const u=checkModelAddress(url,httpOrigin),plain=u.protocol==='http:'
 const list=method==='GET'
 if(list?!/\/(?:models|api\/tags)$/.test(u.pathname):
    method!=='POST'||!body||!/\/(?:chat\/completions|responses|messages|api\/chat|models\/[\w.-]+:generateContent)$/.test(u.pathname))throw Error('请选择与接口地址匹配的协议')
 const outgoing={Accept:'application/json'}
 if(!list)outgoing['Content-Type']='application/json'
 for(const name of ['Authorization','x-api-key','x-goog-api-key','anthropic-version']){
  if(typeof headers[name]==='string')outgoing[name]=headers[name]
 }
 const options={method,headers:outgoing,agent:false,signal:AbortSignal.timeout(list?18000:120000)}
 if(plain)options.lookup=localLookup
 return new Promise((resolve,reject)=>{
  const req=(plain?http:https).request(u,options,r=>{
   const status=r.statusCode
   if(status>=300&&status<400){
    r.resume()
    return reject(Error('接口发生跳转，请填写最终接口地址'))
   }
   let text=''
   r.setEncoding('utf8')
   r.on('data',chunk=>{
    text+=chunk
    if(text.length>8000000)r.destroy(Error('模型返回内容过长'))
   })
   r.on('end',()=>resolve({status,text}))
   r.on('error',reject)
  })
  req.on('error',reject)
  req.end(list?undefined:JSON.stringify(body))
 })
}
async function serveModel(data,res){
 try{
  const {status,text}=await modelRequest(data)
  res.statusCode=status;res.end(text)
 }catch(e){
  res.statusCode=e.name==='AbortError'?504:400
  const message=res.statusCode===504?'请求超时，请确认模型已启动':
   e.code==='ENOTFOUND'?'无法解析接口域名，请检查地址':
   /^(HTTP |接口|请|模型返回)/.test(e.message)?e.message:'连接失败，请检查接口地址、端口和服务状态'
  res.end(JSON.stringify({localError:message}))
 }
}
const server=http.createServer(async(req,res)=>{
 try{
 if(req.headers.host!==host)throw Error('无效地址')
 res.setHeader('Cache-Control','no-store')
 if(req.url==='/'&&req.method==='GET'){
 res.setHeader('Content-Type','text/html;charset=utf-8')
 return res.end(readFileSync(new URL('./weeekly.html',import.meta.url),'utf8').replace('const local=false','const local=true'))
 }
 if(req.method!=='POST'||req.headers.origin!=='http://'+host||req.headers['content-type']!=='application/json')throw Error('请使用本地页面')
 let s='';req.setEncoding('utf8')
 for await(const str of req){s+=str;if(s.length>2000000)throw Error('内容过长')}
 let data=JSON.parse(s)
 res.setHeader('Content-Type','application/json')
 if(req.url==='/pick')return res.end(JSON.stringify(await pick(data.kind)))
 if(req.url==='/git')return res.end(JSON.stringify(await scan(data)))
 if(req.url==='/model')return await serveModel(data,res)
 // 兼容升级前仍未刷新的 Chat Completions 页面。
 if(req.url==='/ai')return await serveModel({...data,method:'POST',headers:data.key?{Authorization:'Bearer '+data.key}:{}},res)
 throw Error('路径不正确')
 }catch(e){res.statusCode=400;res.end(JSON.stringify({error:{message:e.stderr?.toString().slice(0,220)||e.message}}))}
})
export function browserCommand(platform){
 const url='http://'+host
 if(platform==='win32')return ['powershell.exe',['-NoProfile','-Command',"Start-Process '"+url+"'"]]
 return [platform==='darwin'?'open':'xdg-open',[url]]
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 server.on('error',error=>{
  console.error(error.code==='EADDRINUSE'?'端口 43871 已占用。如果已启动 weeekly，请打开 http://'+host+' 或先关闭旧服务。':error.message)
  process.exitCode=1
 })
 server.listen(43871,'127.0.0.1',()=>{
  console.log('weeekly http://'+host+'  ·  Ctrl+C 停止服务')
  if(!process.argv.includes('--open'))return
  const [command,args]=browserCommand(process.platform)
  run(command,args,{windowsHide:true,timeout:15000}).catch(()=>console.log('请手动打开 http://'+host))
 })
}
